/**
 * Real-PostgreSQL test for job status derivation from runs. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is
 * set (CI sets it); migrations are applied by the app's own runner into a throwaway database.
 */
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import {
  createTestDatabase,
  seedMonitor,
} from '../../monitor-control/pg-test-database';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';
import { WORKER_INTERRUPTED_ERROR } from '../../common/security/container-executor.service';
import { DbService } from './db.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('DbService.syncJobStatusFromRuns (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let service: DbService;
  let jobId: string;
  let projectId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    service = new DbService(testDb.db, {} as never);
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    const { db, client } = testDb;
    const { organizationId } = await seedMonitor(db, client);
    const [project] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, organizationId));
    const [job] = await db
      .insert(schema.jobs)
      .values({
        organizationId,
        projectId: project.id,
        name: 'J',
        jobType: 'playwright',
        cronSchedule: null,
      } as never)
      .returning();
    jobId = job.id;
    projectId = project.id;
  });

  const run = async (status: string, at: string) =>
    (
      await testDb.db
        .insert(schema.runs)
        .values({
          jobId,
          projectId,
          status,
          trigger: 'manual',
          createdAt: new Date(at),
        } as never)
        .returning({ id: schema.runs.id })
    )[0].id;
  const jobStatus = async () =>
    (
      await testDb.db
        .select({ status: schema.jobs.status })
        .from(schema.jobs)
        .where(eq(schema.jobs.id, jobId))
    )[0].status;
  const setRun = (id: string, status: string) =>
    testDb.db
      .update(schema.runs)
      .set({ status } as never)
      .where(eq(schema.runs.id, id));

  const setJob = (status: string) =>
    testDb.db
      .update(schema.jobs)
      .set({ status } as never)
      .where(eq(schema.jobs.id, jobId));

  it('newer run finishing first, then the older one, leaves the newest run status and does not stick on running', async () => {
    const a = await run('running', '2026-01-01T00:01:00Z');
    const b = await run('running', '2026-01-01T00:02:00Z');
    await setRun(b, 'passed');
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe('running'); // A is still active
    await setRun(a, 'failed');
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe('passed'); // B is the newest run
  });

  it('keeps the last real result when a newer run is blocked, and ignores an older failure once a newer run passed', async () => {
    await run('failed', '2026-01-01T00:01:00Z');
    const passed = await run('passed', '2026-01-01T00:02:00Z');
    const passedAt = new Date('2026-01-01T00:02:30Z');
    await testDb.db
      .update(schema.runs)
      .set({ completedAt: passedAt })
      .where(eq(schema.runs.id, passed));
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe('passed');
    const blocked = await run('blocked', '2026-01-01T00:03:00Z');
    await testDb.db
      .update(schema.runs)
      .set({ completedAt: new Date('2026-01-01T00:03:00Z') })
      .where(eq(schema.runs.id, blocked));
    await setJob('running');
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe('passed');
    const [job] = await testDb.db
      .select({ lastRunAt: schema.jobs.lastRunAt })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, jobId));
    expect(job.lastRunAt?.toISOString()).toBe(passedAt.toISOString());
  });

  it.each([RUN_CANCELLATION_MARKER, WORKER_INTERRUPTED_ERROR])(
    'keeps the last real result when a newer run says nothing, and still moves lastRunAt: %s',
    async (errorDetails) => {
      const completedAt = new Date('2026-01-01T00:02:30Z');
      const stopped = await run('error', '2026-01-01T00:02:00Z');
      await testDb.db
        .update(schema.runs)
        .set({ errorDetails, completedAt })
        .where(eq(schema.runs.id, stopped));
      await setJob('running');
      await service.syncJobStatusFromRuns(jobId);
      expect(await jobStatus()).toBe('pending');
      await run('passed', '2026-01-01T00:01:00Z');
      await service.syncJobStatusFromRuns(jobId);
      expect(await jobStatus()).toBe('passed');
      const [job] = await testDb.db
        .select({ lastRunAt: schema.jobs.lastRunAt })
        .from(schema.jobs)
        .where(eq(schema.jobs.id, jobId));
      expect(job.lastRunAt?.toISOString()).toBe(completedAt.toISOString());
    },
  );

  it('leaves the status unchanged when the job has no runs', async () => {
    const before = await jobStatus();
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe(before);
  });

  it('settles the job and its lastRunAt when a run is failed because its execution state cannot be verified', async () => {
    const id = await run('running', '2026-01-01T00:01:00Z');
    await setJob('running');
    await service.failRunUnlessCancelled(id, 'Kubernetes unreachable');
    expect(await jobStatus()).toBe('failed');
    const [job] = await testDb.db
      .select({ lastRunAt: schema.jobs.lastRunAt })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, jobId));
    expect(job.lastRunAt).not.toBeNull();
  });

  it('leaves the job alert to send when a run is failed without starting, once and never for a cancelled run', async () => {
    const failed = await run('queued', '2026-01-01T00:01:00Z');
    const cancelled = await run('queued', '2026-01-01T00:02:00Z');
    await testDb.db
      .update(schema.runs)
      .set({ errorDetails: RUN_CANCELLATION_MARKER })
      .where(eq(schema.runs.id, cancelled));
    const reason =
      'Execution capacity stayed full for 30 minutes; the run was not started';
    await service.failRunUnlessCancelled(failed, reason);
    await service.failRunUnlessCancelled(cancelled, reason);

    // No worker is about to send it, so the next sweep may take it at once.
    const due = await service.claimDueJobAlerts();
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      runId: failed,
      jobId,
      errorDetails: reason,
      alert: { finalStatus: 'failed', withReason: true },
    });
    expect(await service.claimDueJobAlerts()).toHaveLength(0);
  });

  it('owes no alert for a run without a job', async () => {
    const id = await run('queued', '2026-01-01T00:01:00Z');
    await testDb.db
      .update(schema.runs)
      .set({ jobId: null })
      .where(eq(schema.runs.id, id));
    await service.failRunUnlessCancelled(id, 'Kubernetes unreachable');
    const [row] = await testDb.db
      .select({ metadata: schema.runs.metadata })
      .from(schema.runs)
      .where(eq(schema.runs.id, id));
    expect(row.metadata ?? {}).not.toHaveProperty('pendingJobAlert');
  });

  it('settles a job left running with no active run, and leaves a job with an active run alone', async () => {
    await run('failed', '2026-01-01T00:01:00Z');
    await setJob('running');
    expect(await service.settleJobsWithoutActiveRuns()).toBeGreaterThanOrEqual(
      1,
    );
    expect(await jobStatus()).toBe('failed');

    await run('queued', '2026-01-01T00:02:00Z');
    await setJob('running');
    await service.settleJobsWithoutActiveRuns();
    expect(await jobStatus()).toBe('running');
  });

  it('keeps an older failure under a newer blocked run, and leaves a non-running job with only blocked runs alone', async () => {
    await run('blocked', '2026-01-01T00:02:00Z');
    await setJob('failed');
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe('failed');
    await run('failed', '2026-01-01T00:01:00Z');
    await setJob('passed');
    await service.syncJobStatusFromRuns(jobId);
    expect(await jobStatus()).toBe('failed');
  });

  it('settles a stuck job with only blocked runs to pending once, and leaves a job with no runs alone', async () => {
    await setJob('running');
    await service.settleJobsWithoutActiveRuns();
    expect(await jobStatus()).toBe('running');
    await run('blocked', '2026-01-01T00:01:00Z');
    expect(await service.settleJobsWithoutActiveRuns()).toBe(1);
    expect(await jobStatus()).toBe('pending');
    expect(await service.settleJobsWithoutActiveRuns()).toBe(0);
  });

  it('never moves lastRunAt backwards', async () => {
    const id = await run('failed', '2026-01-01T00:01:00Z');
    await testDb.db
      .update(schema.runs)
      .set({ completedAt: new Date('2026-01-01T00:05:00Z') })
      .where(eq(schema.runs.id, id));
    const later = new Date('2026-02-01T00:00:00Z');
    await testDb.db
      .update(schema.jobs)
      .set({ lastRunAt: later })
      .where(eq(schema.jobs.id, jobId));
    await service.syncJobStatusFromRuns(jobId);
    const [job] = await testDb.db
      .select({ lastRunAt: schema.jobs.lastRunAt })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, jobId));
    expect(job.lastRunAt?.toISOString()).toBe(later.toISOString());
  });

  it('hides a job being deleted from getJobById and reports it through isJobDeleting', async () => {
    expect(await service.isJobDeleting(jobId)).toBe(false);
    expect((await service.getJobById(jobId))?.id).toBe(jobId);
    await testDb.db
      .update(schema.jobs)
      .set({ deletingAt: new Date() })
      .where(eq(schema.jobs.id, jobId));
    expect(await service.isJobDeleting(jobId)).toBe(true);
    expect(await service.getJobById(jobId)).toBeNull();
    expect(
      await service.getJobById(
        jobId,
        '00000000-0000-4000-8000-000000000001',
        projectId,
      ),
    ).toBeNull();
  });
});
