/**
 * Real-PostgreSQL test for job alerts that survive a worker crash. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL
 * is set (CI sets it); migrations are applied by the app's own runner into a throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../db/schema';
import {
  createTestDatabase,
  seedMonitor,
} from '../../monitor-control/pg-test-database';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';
import { DbService } from './db.service';
import {
  JobNotificationService,
  type JobNotificationParams,
} from './job-notification.service';
import { StalledJobHandlerService } from './stalled-job-handler.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

type Provider = { id: string; config: { preset?: string } };

suite('Job alerts after a worker crash (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let db: DbService;
  let organizationId: string;
  let projectId: string;
  let jobId: string;
  let providers: Provider[];
  let clock: number;
  const send = jest.fn();
  const enqueueSourceRecovery = jest.fn();

  /** A worker: its own services over the shared database. */
  const worker = () =>
    new JobNotificationService(
      db,
      { sendNotificationToMultipleProviders: send } as never,
      {
        enqueueAlertHistoryRows: jest.fn().mockResolvedValue(undefined),
        enqueueSourceRecovery,
      } as never,
    );

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    db = new DbService(testDb.db, {} as never);
    jest
      .spyOn(db, 'getNotificationProviders')
      .mockImplementation(async () => providers as never);
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    ({ organizationId } = await seedMonitor(testDb.db, testDb.client));
    const [project] = await testDb.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, organizationId));
    projectId = project.id;
    providers = [{ id: 'slack', config: {} }];
    await newJob();
    clock = Date.now() - 60 * 60_000;
    enqueueSourceRecovery.mockReset().mockResolvedValue(true);
    send.mockReset().mockImplementation(async (to: Provider[]) => ({
      success: to.length,
      failed: 0,
      results: to.map((provider) => ({ provider, success: true })),
    }));
  });

  const newJob = async (alertConfig: Record<string, unknown> = {}) => {
    const [job] = await testDb.db
      .insert(schema.jobs)
      .values({
        organizationId,
        projectId,
        name: `Checkout ${randomUUID()}`,
        jobType: 'playwright',
        cronSchedule: null,
        alertConfig: {
          enabled: true,
          notificationProviders: ['slack'],
          failureThreshold: 1,
          recoveryThreshold: 1,
          alertOnFailure: true,
          alertOnSuccess: false,
          alertOnTimeout: true,
          ...alertConfig,
        },
      } as never)
      .returning();
    jobId = job.id;
  };

  /** Runs to its final status exactly as a processor does; the caller decides whether the alert is sent. */
  const finish = async (
    status: 'passed' | 'failed',
  ): Promise<JobNotificationParams> => {
    const [run] = await testDb.db
      .insert(schema.runs)
      .values({
        jobId,
        projectId,
        status: 'running',
        trigger: 'manual',
        createdAt: new Date(clock),
        metadata: { keep: 'me' },
      } as never)
      .returning();
    await db.updateRunStatus(run.id, status, '5', undefined, undefined, {
      finalStatus: status,
      durationSeconds: 5,
      totalTests: 2,
      passedTests: status === 'passed' ? 2 : 1,
      jobType: 'playwright',
    });
    // Spread the history out: every run finishes 30 seconds after it started, one a minute.
    await testDb.db
      .update(schema.runs)
      .set({ completedAt: new Date(clock + 30_000) })
      .where(eq(schema.runs.id, run.id));
    clock += 60_000;
    return {
      jobId,
      runId: run.id,
      finalStatus: status,
      durationSeconds: 5,
      results: [{ success: status === 'passed' }],
    };
  };

  /** Ends the lease of every owed alert. */
  const expireLeases = () =>
    testDb.db
      .update(schema.runs)
      .set({
        metadata: sql`jsonb_set(${schema.runs.metadata}, '{pendingJobAlert,dueAt}', '0')`,
      })
      .where(sql`${schema.runs.metadata} ? 'pendingJobAlert'`);
  const sweep = async () => {
    await expireLeases();
    return worker().redeliverPendingAlerts();
  };
  /** The periodic sweep every worker runs, over the given alert service. */
  const stalledSweep = async (alerts: unknown) => {
    const handler = new StalledJobHandlerService(
      db,
      { get: jest.fn() } as never,
      { hasActiveExecution: jest.fn().mockResolvedValue(false) } as never,
      alerts as never,
    ) as unknown as {
      redisClient: object;
      isBullMqJobActive: () => Promise<boolean>;
      checkAndHandleStalledJobs: () => Promise<void>;
    };
    handler.redisClient = {};
    jest.spyOn(handler, 'isBullMqJobActive').mockResolvedValue(false);
    await handler.checkAndHandleStalledJobs();
  };
  const metadataOf = async (runId: string) =>
    (
      await testDb.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, runId))
    )[0].metadata as Record<string, Record<string, unknown>>;
  const alertsOf = (runId: string) =>
    testDb.db
      .select()
      .from(schema.alertHistory)
      .where(eq(schema.alertHistory.runId, runId));
  const sentTo = (call = 0) =>
    (send.mock.calls[call][0] as Provider[]).map((provider) => provider.id);

  it('sends the alert of a run whose worker died right after saving its final status, once', async () => {
    const run = await finish('failed');

    await expireLeases();
    await stalledSweep(worker());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatchObject({
      type: 'job_failed',
      metadata: { runId: run.runId, totalTests: 2, passedTests: 1 },
    });
    expect(await alertsOf(run.runId)).toMatchObject([{ status: 'sent' }]);
    expect(await metadataOf(run.runId)).toEqual({ keep: 'me' });

    expect(await sweep()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('owes nothing once the worker that finished the run has alerted', async () => {
    const run = await finish('failed');
    await worker().handleJobNotifications(run);
    expect(await sweep()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('leaves the alert to its own worker during the lease, and to one sweep after it', async () => {
    await finish('failed');
    expect(await worker().redeliverPendingAlerts()).toBe(0);

    await expireLeases();
    const taken = await Promise.all(
      [1, 2, 3].map(() => worker().redeliverPendingAlerts()),
    );
    expect(taken.reduce((a, b) => a + b)).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends only to the channel left pending when the worker died while sending', async () => {
    providers = [
      { id: 'slack', config: {} },
      { id: 'email', config: {} },
    ];
    const run = await finish('failed');
    // Both channels reserved, one delivery recorded, then the process is gone.
    const rows = await db.claimJobAlertSlots({
      jobId,
      runId: run.runId,
      type: 'job_failed',
      providerIds: ['slack', 'email'],
      message: 'm',
      jobName: 'Checkout',
      shouldAlert: () => true,
    });
    await db.finishJobAlert(rows.get('slack')!, 'sent');

    await sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sentTo()).toEqual(['email']);
    expect((await alertsOf(run.runId)).map((row) => row.status)).toEqual([
      'sent',
      'sent',
    ]);
  });

  it('judges the threshold on the history the run had, not on later runs', async () => {
    await newJob({ failureThreshold: 2 });
    await worker().handleJobNotifications(await finish('failed'));
    const lost = await finish('failed');
    await worker().handleJobNotifications(await finish('passed'));
    expect(send).not.toHaveBeenCalled();

    await sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatchObject({
      metadata: { runId: lost.runId, consecutiveFailures: 2 },
    });
  });

  it('is not held back by the alert of a later streak', async () => {
    const lost = await finish('failed');
    await worker().handleJobNotifications(await finish('passed'));
    await worker().handleJobNotifications(await finish('failed'));
    expect(send).toHaveBeenCalledTimes(1);

    await sweep();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatchObject({
      metadata: { runId: lost.runId },
    });
  });

  it('does not hold back the first alert of the next streak', async () => {
    await finish('failed');
    await worker().handleJobNotifications(await finish('passed'));
    await sweep();
    expect(send).toHaveBeenCalledTimes(1);

    const next = await finish('failed');
    await worker().handleJobNotifications(next);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatchObject({
      metadata: { runId: next.runId },
    });
  });

  it.each(['getNotificationProviders', 'getRecentRunsForJob'] as const)(
    'keeps the alert owed when %s cannot read the database',
    async (method) => {
      await newJob({ failureThreshold: 2 });
      await worker().handleJobNotifications(await finish('failed'));
      const run = await finish('failed');
      const broken = new DbService(
        {
          query: new Proxy(testDb.db.query, {
            get: (query, table) => {
              if (table === 'notificationProviders')
                throw new Error('database unavailable');
              return query[table as keyof typeof query];
            },
          }),
          select: () => {
            throw new Error('database unavailable');
          },
          update: testDb.db.update.bind(testDb.db),
        } as never,
        {} as never,
      );
      // Only the named lookup fails; the rest is the real thing.
      const flaky = jest
        .spyOn(db, method)
        .mockImplementation((...args: unknown[]) =>
          (broken[method] as (...a: unknown[]) => Promise<never>)(...args),
        );
      try {
        await worker().handleJobNotifications(run);
      } finally {
        flaky.mockRestore();
        jest
          .spyOn(db, 'getNotificationProviders')
          .mockImplementation(async () => providers as never);
      }
      expect(send).not.toHaveBeenCalled();
      await sweep();
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a delivery recorded as sent when an earlier sender reports late', async () => {
    const run = await finish('failed');
    await sweep();
    const [row] = await alertsOf(run.runId);
    await db.finishJobAlert(row.id, 'failed', 'timed out');
    expect(await alertsOf(run.runId)).toMatchObject([{ status: 'sent' }]);
  });

  it('does not repeat an alert a later failure of the same streak already sent', async () => {
    await finish('failed');
    await worker().handleJobNotifications(await finish('failed'));
    expect(send).toHaveBeenCalledTimes(1);
    await sweep();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('opens no page for a failure the job has passed since', async () => {
    providers = [
      { id: 'slack', config: {} },
      { id: 'pd', config: { preset: 'pagerduty' } },
    ];
    await finish('failed');
    await sweep();
    expect(sentTo()).toEqual(['slack', 'pd']);

    await newJob();
    send.mockClear();
    await finish('failed');
    await worker().handleJobNotifications(await finish('passed'));
    await sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sentTo()).toEqual(['slack']);
  });

  it('still opens the page when the passes since do not reach the recovery threshold', async () => {
    providers = [
      { id: 'slack', config: {} },
      { id: 'pd', config: { preset: 'pagerduty' } },
    ];
    await newJob({ recoveryThreshold: 2 });
    await finish('failed');
    await worker().handleJobNotifications(await finish('passed'));
    // Another failure in between: two passes, but never two in a row.
    await worker().handleJobNotifications(await finish('failed'));
    await worker().handleJobNotifications(await finish('passed'));
    send.mockClear();
    await sweep();
    expect(sentTo()).toEqual(['slack', 'pd']);
  });

  it('still opens the page when the pass since began before the failed run', async () => {
    providers = [{ id: 'pd', config: { preset: 'pagerduty' } }];
    const failed = await finish('failed');
    const passed = await finish('passed');
    const [{ createdAt }] = await testDb.db
      .select({ createdAt: schema.runs.createdAt })
      .from(schema.runs)
      .where(eq(schema.runs.id, failed.runId));
    await testDb.db
      .update(schema.runs)
      .set({ createdAt: new Date(createdAt!.getTime() - 10_000) })
      .where(eq(schema.runs.id, passed.runId));
    await worker().handleJobNotifications(passed);
    send.mockClear();
    await sweep();
    expect(sentTo()).toEqual(['pd']);
  });

  it('signals the recovery of a lost pass although a later run passed too', async () => {
    await worker().handleJobNotifications(await finish('failed'));
    const lost = await finish('passed');
    await worker().handleJobNotifications(await finish('passed'));
    expect(enqueueSourceRecovery).not.toHaveBeenCalled();

    await sweep();
    const [run] = await testDb.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, lost.runId));
    expect(enqueueSourceRecovery).toHaveBeenCalledTimes(1);
    expect(enqueueSourceRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ recoveredAt: run.completedAt!.toISOString() }),
    );
  });

  it('sends a lost success alert, but not to a channel that already has it', async () => {
    await newJob({ alertOnSuccess: true });
    providers = [
      { id: 'slack', config: {} },
      { id: 'email', config: {} },
    ];
    const run = await finish('passed');
    await db.saveAlertHistory(
      jobId,
      'job_success',
      'slack',
      'sent',
      'm',
      undefined,
      'Checkout',
      undefined,
      undefined,
      run.runId,
    );
    await sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sentTo()).toEqual(['email']);
  });

  it('keeps the alert owed after an error, and gives up after five takeovers', async () => {
    const run = await finish('failed');
    const getJob = jest
      .spyOn(db, 'getJobById')
      .mockRejectedValue(new Error('database unavailable'));
    try {
      await worker().handleJobNotifications(run);
      for (let i = 0; i < 5; i++) expect(await sweep()).toBe(1);
      expect(await sweep()).toBe(0);
      expect((await metadataOf(run.runId)).pendingJobAlert.attempts).toBe(5);
    } finally {
      getJob.mockRestore();
    }
  });

  it('drops an alert older than a day', async () => {
    const run = await finish('failed');
    await testDb.db
      .update(schema.runs)
      .set({ completedAt: new Date(Date.now() - 25 * 60 * 60_000) })
      .where(eq(schema.runs.id, run.runId));
    expect(await sweep()).toBe(0);
  });

  it('owes the alert of a run the stalled sweep fails, but not of a cancelled one', async () => {
    const stuck = (errorDetails: string | null) =>
      testDb.db
        .insert(schema.runs)
        .values({
          jobId,
          projectId,
          status: 'running',
          trigger: 'manual',
          startedAt: new Date(Date.now() - 3 * 60 * 60_000),
          errorDetails,
        } as never)
        .returning();
    const [stalled] = await stuck(null);
    const [cancelled] = await stuck(RUN_CANCELLATION_MARKER);
    // This worker dies before it alerts.
    await stalledSweep({
      redeliverPendingAlerts: jest.fn().mockResolvedValue(0),
      handleJobNotifications: jest.fn().mockResolvedValue(undefined),
    });

    expect((await metadataOf(stalled.id)).pendingJobAlert).toMatchObject({
      finalStatus: 'error',
      withReason: true,
    });
    expect(await metadataOf(cancelled.id)).not.toHaveProperty(
      'pendingJobAlert',
    );
    await sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatchObject({
      metadata: {
        runId: stalled.id,
        duration: 3 * 60 * 60,
        errorMessage:
          'Execution timed out - marked as stalled by automatic recovery',
      },
    });
  });

  /** The app's scheduler leaves one blocked run for the whole spell (trial or plan ended, spending limit). */
  const blocked = () =>
    testDb.db.insert(schema.runs).values({
      jobId,
      projectId,
      status: 'blocked',
      trigger: 'schedule',
      errorDetails: 'Monthly spending limit reached',
      createdAt: new Date(clock),
      completedAt: new Date(clock),
    } as never);

  it('signals the recovery of a job whose runs were blocked for days between its failure and its next pass', async () => {
    const day = 24 * 60 * 60_000;
    clock = Date.now() - 4 * day;
    await worker().handleJobNotifications(await finish('failed'));
    await blocked();
    // Past the two days in which the app's incident sweep would still repair a lost signal.
    clock = Date.now() - 60 * 60_000;
    await worker().handleJobNotifications(await finish('passed'));
    expect(enqueueSourceRecovery).toHaveBeenCalledTimes(1);
  });

  it('sends the success alert although a run between the two passes was blocked', async () => {
    await newJob({ recoveryThreshold: 2, alertOnSuccess: true });
    await worker().handleJobNotifications(await finish('failed'));
    await worker().handleJobNotifications(await finish('passed'));
    await blocked();
    clock += 60_000;
    await worker().handleJobNotifications(await finish('passed'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatchObject({ type: 'job_success' });
  });

  it('signals no recovery for a pass when a newer run failed and later ones were blocked', async () => {
    await worker().handleJobNotifications(await finish('failed'));
    const pass = await finish('passed');
    await finish('failed');
    await blocked();
    await worker().handleJobNotifications(pass);
    expect(enqueueSourceRecovery).not.toHaveBeenCalled();
  });
});
