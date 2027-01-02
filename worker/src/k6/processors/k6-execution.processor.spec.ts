jest.mock('../../execution/services/run-callback', () => ({
  ...jest.requireActual('../../execution/services/run-callback'),
  withRunCallback: jest.fn((_db, _runId, callback) => callback()),
}));
jest.mock('execa', () => ({
  execa: jest.fn(),
}));

import {
  getFailedHttpRequestCount,
  K6ExecutionProcessor,
} from './k6-execution.processor';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { attachBillableMs } from '../../common/billable-ms';
import { RunInterruptedError } from '../../common/run-interrupted.error';
import { clearLocationCapabilityCache } from '../../common/location/location-capability';
import { CAPACITY_DEFERRAL_LIMIT } from '../../common/capacity-deferral';
import { ExecutionCapacityError } from '../../execution/services/execution-admission.service';
import { K6ExecutionTask } from '../services/k6-execution.service';
import type { ExecutionUsageTransaction } from '../../execution/services/execution-usage-receipts';

describe('k6 HTTP failure metrics', () => {
  it('uses http_req_failed passes instead of check failures', () => {
    expect(
      getFailedHttpRequestCount({
        http_reqs: { count: 20 },
        http_req_failed: { passes: 3, fails: 17, rate: 0.15 },
        checks: { fails: 9 },
      }),
    ).toBe(3);
  });

  it('falls back to the failure rate when counts are absent', () => {
    expect(
      getFailedHttpRequestCount({
        http_reqs: { count: 20 },
        http_req_failed: { rate: 0.1 },
      }),
    ).toBe(2);
  });
});

describe('k6 durable completion', () => {
  it.each([
    [false, false, true],
    [true, false, true],
    [false, true, true],
    [false, false, false],
  ])(
    'persists terminal results in the receipt transaction (existing result: %s, retry: %s, test exists: %s)',
    async (existing, retry, testExists) => {
      const result = {
        success: true,
        durationMs: 61000,
        billableMs: 61000,
        billingVirtualUsers: 10,
        thresholdsPassed: true,
        // Settling the reservation waited for the database since then.
        finishedAtMs: Date.now() - 30_000,
        // A script can add any number to a built-in metric. The columns hold whole numbers up to 2^31 - 1.
        summary: {
          metrics: {
            vus_max: { max: 10.4 },
            http_reqs: { count: 5_000_000_001, rate: Infinity },
            http_req_failed: { passes: -1 },
            http_req_duration: { avg: 1.6, 'p(95)': 3e9, 'p(99)': 2 },
          },
          runId: 'x',
        },
      };
      const transactionWhere = jest.fn().mockResolvedValue(undefined);
      const transactionSet = jest
        .fn()
        .mockReturnValue({ where: transactionWhere });
      const values = jest.fn().mockResolvedValue(undefined);
      const forKeyShare = jest
        .fn()
        .mockResolvedValue(testExists ? [{ id: 'test-id' }] : []);
      const tx = {
        query: {
          k6PerformanceRuns: {
            findFirst: jest
              .fn()
              .mockResolvedValue(existing ? { id: 'existing' } : undefined),
          },
        },
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({ for: forKeyShare }),
          }),
        }),
        insert: jest.fn().mockReturnValue({ values }),
        update: jest.fn().mockReturnValue({ set: transactionSet }),
      };
      const outsideWhere = jest.fn().mockResolvedValue(undefined);
      const outsideSet = jest.fn().mockReturnValue({ where: outsideWhere });
      const db = {
        update: jest.fn().mockReturnValue({ set: outsideSet }),
        insert: jest.fn(),
        // Location capability lookup (k6 backstop)
        execute: jest
          .fn()
          .mockResolvedValue([{ supports_browser: true, supports_k6: true }]),
      };
      const usage = {
        shouldBlockExecution: jest.fn().mockResolvedValue({ blocked: false }),
        trackK6Execution: jest.fn().mockResolvedValue({ blocked: false }),
        completeRunWithUsage: jest.fn(
          async (
            _input: unknown,
            persist: (transaction: ExecutionUsageTransaction) => Promise<void>,
          ) => {
            await persist(tx as unknown as ExecutionUsageTransaction);
          },
        ),
      };
      type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;
      const execute = jest.fn().mockResolvedValue(result);
      const getTerminalRun = jest.fn().mockResolvedValue(undefined);
      const processor = new K6ExecutionProcessor(
        {
          runK6Test: execute,
          hasActiveExecution: jest.fn().mockResolvedValue(false),
        } as unknown as Dependencies[0],
        {
          db,
          getTerminalRun,
          claimRunExecution: jest.fn().mockResolvedValue(true),
          isJobDeleting: jest.fn().mockResolvedValue(false),
          finalizeCancelledRun: jest.fn().mockResolvedValue(false),
        } as unknown as Dependencies[1],
        { get: () => 'eu' } as unknown as Dependencies[2],
        {} as Dependencies[3],
        usage as unknown as Dependencies[4],
        {} as Dependencies[5],
        {
          isCancelled: jest.fn().mockResolvedValue(false),
        } as unknown as Dependencies[6],
        {
          updateRequirementCoverageAfterRun: jest.fn(),
        } as unknown as Dependencies[7],
      );
      const job = {
        id: 'queue-id',
        data: {
          runId: 'run-id',
          testId: 'test-id',
          organizationId: 'org-id',
          projectId: 'project-id',
          script: '',
          tests: [],
        },
      } as unknown as Job<K6ExecutionTask>;
      if (retry) {
        job.opts = { attempts: 2 };
        job.attemptsMade = 0;
        // The container had run for 20s before the transient failure.
        execute.mockRejectedValueOnce(
          attachBillableMs(new Error('temporary failure'), 20_000),
        );
        await expect(processor.process(job)).rejects.toThrow(
          'temporary failure',
        );
        // The failed attempt is not metered; only the retry that completes the run is.
        expect(usage.completeRunWithUsage).not.toHaveBeenCalled();
        expect(outsideSet).toHaveBeenCalledTimes(1);
        expect(outsideSet).toHaveBeenLastCalledWith(
          expect.objectContaining({ status: 'running' }),
        );
        job.attemptsMade = 1;
      }
      await expect(processor.process(job)).resolves.toMatchObject({
        success: true,
      });
      expect(usage.completeRunWithUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'run-id',
          organizationId: 'org-id',
          eventType: 'k6_execution',
          durationMs: 61000,
          virtualUsers: 10,
        }),
        expect.any(Function),
      );
      expect(tx.insert).toHaveBeenCalledTimes(existing ? 0 : 1);
      if (!existing) {
        expect(forKeyShare).toHaveBeenCalledWith('key share');
        // A test deleted mid-run must not fail the result: the link is dropped.
        expect(values).toHaveBeenCalledWith(
          expect.objectContaining({
            testId: testExists ? 'test-id' : null,
            totalRequests: 2_147_483_647,
            failedRequests: 0,
            requestRate: 2_147_483_647,
            avgResponseTimeMs: 2,
            p95ResponseTimeMs: 2_147_483_647,
            p99ResponseTimeMs: 2,
            vusMax: 10,
            completedAt: new Date(result.finishedAtMs),
          }),
        );
      }
      expect(transactionSet).toHaveBeenCalledWith(
        expect.objectContaining({
          completedAt: new Date(result.finishedAtMs),
        }),
      );
      // Postgres cannot tell the type of a bare parameter in to_jsonb, so a run id in the file broke the save.
      expect(transactionSet).not.toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.anything() as unknown }),
      );
      expect(transactionSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'passed', durationMs: 61000 }),
      );
      expect(db.insert).not.toHaveBeenCalled();
      expect(outsideSet).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (!existing && !retry) {
        getTerminalRun.mockResolvedValue({
          status: 'passed',
          errorDetails: null,
        });
        await expect(processor.process(job)).resolves.toMatchObject({
          success: true,
        });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(usage.completeRunWithUsage).toHaveBeenCalledTimes(1);
      }

      expect(outsideSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'running' }),
      );
    },
  );
});

describe('k6 location capability backstop', () => {
  type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;

  function build(execute: jest.Mock) {
    const where = jest.fn().mockResolvedValue(undefined);
    const set = jest.fn().mockReturnValue({ where });
    const db = { update: jest.fn().mockReturnValue({ set }), execute };
    const runK6Test = jest.fn();
    const processor = new K6ExecutionProcessor(
      {
        runK6Test,
        hasActiveExecution: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[0],
      {
        db,
        getTerminalRun: jest.fn().mockResolvedValue(undefined),
        claimRunExecution: jest.fn().mockResolvedValue(true),
        isJobDeleting: jest.fn().mockResolvedValue(false),
        finalizeCancelledRun: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[1],
      { get: () => 'us-east' } as unknown as Dependencies[2],
      {} as Dependencies[3],
      {
        shouldBlockExecution: jest.fn().mockResolvedValue({ blocked: false }),
      } as unknown as Dependencies[4],
      {} as Dependencies[5],
      {
        isCancelled: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[6],
      {
        updateRequirementCoverageAfterRun: jest.fn(),
      } as unknown as Dependencies[7],
    );
    return { processor, set, runK6Test };
  }

  const job = (location: string) =>
    ({
      id: 'queue-id',
      data: {
        runId: 'run-id',
        testId: 'test-id',
        organizationId: 'org-id',
        projectId: 'project-id',
        script: '',
        tests: [],
        location,
      },
    }) as unknown as Job<K6ExecutionTask>;

  beforeEach(() => clearLocationCapabilityCache());

  it('fails the run (not left queued) when the location lost k6 capability', async () => {
    const { processor, set, runK6Test } = build(
      jest
        .fn()
        .mockResolvedValue([{ supports_browser: false, supports_k6: false }]),
    );
    await expect(processor.handleProcess(job('us-east'))).rejects.toThrow(
      /does not support k6/,
    );
    expect(runK6Test).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('does not check capability for global or wildcard locations', async () => {
    const execute = jest.fn();
    const { processor, runK6Test } = build(execute);
    runK6Test.mockRejectedValue(new Error('stop after backstop'));
    await expect(processor.handleProcess(job('global'))).rejects.toThrow(
      'stop after backstop',
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('k6 container-start metering', () => {
  type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;

  function build(runK6Test: jest.Mock) {
    const where = jest.fn().mockResolvedValue(undefined);
    const set = jest.fn().mockReturnValue({ where });
    const db = {
      update: jest.fn().mockReturnValue({ set }),
      insert: jest.fn(),
      execute: jest
        .fn()
        .mockResolvedValue([{ supports_browser: true, supports_k6: true }]),
    };
    const usage = {
      shouldBlockExecution: jest.fn().mockResolvedValue({ blocked: false }),
      trackK6Execution: jest.fn().mockResolvedValue({ blocked: false }),
      completeRunWithUsage: jest.fn().mockResolvedValue(undefined),
    };
    const dbService = {
      db,
      getTerminalRun: jest.fn().mockResolvedValue(undefined),
      claimRunExecution: jest.fn().mockResolvedValue(true),
      isJobDeleting: jest.fn().mockResolvedValue(false),
      finalizeCancelledRun: jest.fn().mockResolvedValue(false),
      getRunStatusesForJob: jest.fn(),
      syncJobStatusFromRuns: jest.fn().mockResolvedValue(undefined),
      updateRunStatus: jest.fn().mockResolvedValue(undefined),
      failRunUnlessCancelled: jest.fn().mockResolvedValue(undefined),
    };
    const processor = new K6ExecutionProcessor(
      {
        runK6Test,
        hasActiveExecution: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[0],
      dbService as unknown as Dependencies[1],
      { get: () => 'eu' } as unknown as Dependencies[2],
      {} as Dependencies[3],
      usage as unknown as Dependencies[4],
      {} as Dependencies[5],
      {
        isCancelled: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[6],
      {
        updateRequirementCoverageAfterRun: jest.fn(),
      } as unknown as Dependencies[7],
    );
    return { processor, usage, set, dbService };
  }

  const job = () =>
    ({
      id: 'queue-id',
      opts: { attempts: 1 },
      attemptsMade: 0,
      data: {
        runId: 'run-id',
        testId: 'test-id',
        organizationId: 'org-id',
        projectId: 'project-id',
        script: '',
        tests: [],
      },
    }) as unknown as Job<K6ExecutionTask>;

  it('marks the run running without clobbering an admission-time startedAt', async () => {
    const runK6Test = jest.fn().mockRejectedValue(new Error('stop after mark'));
    const { processor, set } = build(runK6Test);
    await expect(processor.process(job())).rejects.toThrow();
    const runningMark = set.mock.calls.find(
      ([values]) => values.status === 'running',
    );
    expect(runningMark).toBeDefined();
    // startedAt must be a coalesce() SQL expression, not a fresh Date.
    expect(runningMark![0].startedAt).not.toBeInstanceOf(Date);
  });

  describe('capacity wait give-up', () => {
    const exhaustedJob = () => {
      const base = job();
      Object.assign(base.data, { _capacityDeferrals: CAPACITY_DEFERRAL_LIMIT });
      return base;
    };

    it('fails the run that never got a slot, unless cancelled, in one guarded write', async () => {
      const runK6Test = jest
        .fn()
        .mockRejectedValue(new ExecutionCapacityError('busy'));
      const { processor, dbService } = build(runK6Test);

      await expect(processor.process(exhaustedJob())).rejects.toThrow(
        /capacity stayed occupied/,
      );

      expect(dbService.failRunUnlessCancelled).toHaveBeenCalledWith(
        'run-id',
        expect.stringContaining('capacity stayed occupied'),
      );
      expect(dbService.updateRunStatus).not.toHaveBeenCalled();
    });

    it('still gives up the job when the guarded write errors', async () => {
      const runK6Test = jest
        .fn()
        .mockRejectedValue(new ExecutionCapacityError('busy'));
      const { processor, dbService } = build(runK6Test);
      dbService.failRunUnlessCancelled.mockRejectedValue(new Error('db down'));

      await expect(processor.process(exhaustedJob())).rejects.toThrow(
        /capacity stayed occupied/,
      );
    });
  });

  it('settles the job when a run is cancelled before processing', async () => {
    const runK6Test = jest.fn();
    const { processor, set, dbService } = build(runK6Test);
    (
      processor as unknown as {
        cancellationService: { isCancelled: jest.Mock };
      }
    ).cancellationService.isCancelled = jest.fn().mockResolvedValue(true);
    const cancelled = job();
    Object.assign(cancelled.data, { jobId: 'job-id' });
    await expect(processor.process(cancelled)).resolves.toMatchObject({
      success: false,
    });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error' }),
    );
    expect(dbService.syncJobStatusFromRuns).toHaveBeenCalledWith('job-id');
    expect(runK6Test).not.toHaveBeenCalled();
  });

  it('marks a run blocked by usage, settles its job, and leaves lastRunAt alone', async () => {
    const runK6Test = jest.fn();
    const { processor, set, usage, dbService } = build(runK6Test);
    usage.shouldBlockExecution.mockResolvedValue({
      blocked: true,
      reason: 'limit',
    });
    (
      processor as unknown as {
        hardStopNotificationService: { notify: jest.Mock };
      }
    ).hardStopNotificationService = {
      notify: jest.fn().mockResolvedValue(undefined),
    };
    const blocked = job();
    Object.assign(blocked.data, { jobId: 'job-id' });
    await expect(processor.process(blocked)).resolves.toMatchObject({
      success: false,
    });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'blocked' }),
    );
    expect(dbService.syncJobStatusFromRuns).toHaveBeenCalledWith('job-id');
    expect(set.mock.calls.some(([values]) => 'lastRunAt' in values)).toBe(
      false,
    );
    expect(runK6Test).not.toHaveBeenCalled();
  });

  it('retries while a failed billing check has attempts left, then blocks on the last attempt', async () => {
    const runK6Test = jest.fn();
    const { processor, set, usage, dbService } = build(runK6Test);
    usage.shouldBlockExecution.mockResolvedValue({
      blocked: true,
      reason: 'Unable to verify the organization spending limit',
    });
    const retrying = Object.assign(job(), {
      opts: { attempts: 3 },
      attemptsMade: 0,
    });
    Object.assign(retrying.data, { jobId: 'job-id' });
    await expect(processor.process(retrying)).rejects.toThrow(
      'Billing check unavailable; retrying',
    );
    expect(set).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'blocked' }),
    );
    expect(dbService.syncJobStatusFromRuns).not.toHaveBeenCalled();
    const last = Object.assign(job(), {
      opts: { attempts: 3 },
      attemptsMade: 2,
    });
    await processor.process(last);
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'blocked' }),
    );
    expect(runK6Test).not.toHaveBeenCalled();
  });

  it('sends the limit email only for a real limit, not a failed billing check', async () => {
    const { processor, usage } = build(jest.fn());
    const notify = jest.fn().mockResolvedValue(undefined);
    (
      processor as unknown as {
        hardStopNotificationService: { notify: jest.Mock };
      }
    ).hardStopNotificationService = { notify };
    usage.shouldBlockExecution.mockResolvedValue({
      blocked: true,
      reason: 'Unable to verify the organization spending limit',
    });
    await processor.process(job());
    expect(notify).not.toHaveBeenCalled();
    usage.shouldBlockExecution.mockResolvedValue({
      blocked: true,
      reason:
        'Monthly spending limit of $70.00 reached. Current spending: $70.00.',
    });
    await processor.process(job());
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('fails the run terminally when Kubernetes stays unreachable past the bounded wait', async () => {
    const runK6Test = jest.fn();
    const { processor, set, usage, dbService } = build(runK6Test);
    (
      processor as unknown as {
        k6ExecutionService: { hasActiveExecution: jest.Mock };
      }
    ).k6ExecutionService.hasActiveExecution = jest
      .fn()
      .mockRejectedValue(
        new Error('Unable to verify Kubernetes execution state'),
      );
    const failure = processor.process(job());
    await expect(failure).rejects.toThrow(
      /Unable to verify Kubernetes execution state/,
    );
    await expect(failure).rejects.toBeInstanceOf(UnrecoverableError);
    expect(dbService.failRunUnlessCancelled).toHaveBeenCalledWith(
      'run-id',
      expect.stringContaining('Unable to verify Kubernetes execution state'),
      { onlyUnclaimed: false },
    );
    expect(set).not.toHaveBeenCalled();
    expect(runK6Test).not.toHaveBeenCalled();
    expect(usage.completeRunWithUsage).not.toHaveBeenCalled();
  });

  it('defers a run that finds the pod busy without consuming an attempt', async () => {
    const runK6Test = jest
      .fn()
      .mockRejectedValue(new ExecutionCapacityError('busy'));
    const { processor, usage } = build(runK6Test);
    const queued = Object.assign(job(), {
      opts: { attempts: 3 },
      token: 'token',
      updateData: jest.fn().mockResolvedValue(undefined),
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
    });

    await expect(processor.process(queued)).rejects.toBeInstanceOf(
      DelayedError,
    );

    expect(queued.moveToDelayed).toHaveBeenCalledTimes(1);
    expect(queued.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ _capacityDeferrals: 1 }),
    );
    expect(usage.completeRunWithUsage).not.toHaveBeenCalled();
  });

  it('does not retry (and re-run k6) when a finished run cannot be saved', async () => {
    const runK6Test = jest.fn().mockResolvedValue({
      success: true,
      timedOut: false,
      runId: 'run-id',
      durationMs: 4000,
      billableMs: 4000,
      billingVirtualUsers: 1,
      summary: {},
      thresholdsPassed: true,
      error: null,
    });
    const { processor, usage } = build(runK6Test);
    // A database error repeats the query's values, so here the whole summary.
    usage.completeRunWithUsage.mockRejectedValueOnce(
      new Error(`db down, params: ${'x'.repeat(1_000_000)}`),
    );
    const queued = Object.assign(job(), { opts: { attempts: 3 } });

    const failure = processor.process(queued);

    await expect(failure).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(failure).rejects.toThrow(
      /^k6 finished but its result could not be saved: db down, params: x{900,1000}$/,
    );
    expect(runK6Test).toHaveBeenCalledTimes(1);
    // The unsaved result is not metered: only the failed save attempt reached the usage tracker.
    expect(usage.completeRunWithUsage).toHaveBeenCalledTimes(1);
  });

  it('keeps the result of a finished run when the database is away for a moment', async () => {
    const runK6Test = jest.fn().mockResolvedValue({
      success: true,
      timedOut: false,
      runId: 'run-id',
      durationMs: 4000,
      billableMs: 4000,
      billingVirtualUsers: 1,
      summary: {},
      thresholdsPassed: true,
      error: null,
    });
    const { processor, usage } = build(runK6Test);
    const away = Object.assign(new Error('write CONNECTION_CLOSED'), {
      code: 'CONNECTION_CLOSED',
    });
    usage.completeRunWithUsage
      .mockRejectedValueOnce(away)
      .mockRejectedValueOnce(new Error('Failed query', { cause: away }));

    await expect(processor.process(job())).resolves.toMatchObject({
      success: true,
    });
    expect(runK6Test).toHaveBeenCalledTimes(1);
    expect(usage.completeRunWithUsage).toHaveBeenCalledTimes(3);
  });

  it('records a restart-interrupted run as an error without alerting anyone', async () => {
    const runK6Test = jest.fn().mockResolvedValue({
      success: false,
      interrupted: true,
      timedOut: false,
      runId: 'run-id',
      durationMs: 4000,
      billableMs: 4000,
      billingVirtualUsers: 1,
      summary: null,
      thresholdsPassed: false,
      error: 'Interrupted by worker restart',
    });
    const { processor } = build(runK6Test);
    const notify = jest.fn().mockResolvedValue(undefined);
    (
      processor as unknown as {
        jobNotificationService: { handleJobNotifications: jest.Mock };
      }
    ).jobNotificationService = { handleJobNotifications: notify };
    const queued = job();
    Object.assign(queued.data, { jobId: 'job-1' });

    const result = await processor.process(queued);

    expect(result).toMatchObject({
      success: false,
      error: 'Interrupted by worker restart',
    });
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: true, finalStatus: 'error' }),
    );
  });

  it.each([
    ['a crash', new UnrecoverableError('bad script'), true],
    ['a restart', new RunInterruptedError('interrupted'), false],
  ])(
    'saves the alert owed for %s with the failed status',
    async (_name, error, owes) => {
      const { processor, set } = build(jest.fn().mockRejectedValue(error));
      (
        processor as unknown as {
          jobNotificationService: { handleJobNotifications: jest.Mock };
        }
      ).jobNotificationService = {
        handleJobNotifications: jest.fn().mockResolvedValue(undefined),
      };
      const queued = job();
      Object.assign(queued.data, { jobId: 'job-1' });
      await expect(processor.process(queued)).rejects.toThrow();

      const [final] = set.mock.calls
        .map(([values]) => values as { completedAt?: Date; metadata?: SQL })
        .filter((values) => values.completedAt);
      expect(final).toBeDefined();
      if (!owes) return expect(final.metadata).toBeUndefined();
      expect(
        new PgDialect().sqlToQuery(final.metadata!).params.join(),
      ).toContain('"finalStatus":"failed"');
    },
  );

  it('records a genuine failure of a job being deleted as cancelled and sends no alert', async () => {
    const runK6Test = jest.fn().mockResolvedValue({
      success: false,
      timedOut: false,
      runId: 'run-id',
      durationMs: 4000,
      billableMs: 4000,
      billingVirtualUsers: 1,
      summary: { metrics: {} },
      thresholdsPassed: false,
      error: 'thresholds crossed',
    });
    const { processor, dbService } = build(runK6Test);
    dbService.isJobDeleting.mockResolvedValue(true);
    const notify = jest.fn().mockResolvedValue(undefined);
    (
      processor as unknown as {
        jobNotificationService: { handleJobNotifications: jest.Mock };
      }
    ).jobNotificationService = { handleJobNotifications: notify };
    const queued = job();
    Object.assign(queued.data, { jobId: 'job-1' });

    const result = await processor.process(queued);

    expect(dbService.isJobDeleting).toHaveBeenCalledWith('job-1');
    expect(result).toMatchObject({ error: 'Cancellation requested by user' });
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: true, finalStatus: 'error' }),
    );
  });

  it('does not retry a crash of a job being deleted and records it as cancelled', async () => {
    const runK6Test = jest
      .fn()
      .mockRejectedValue(new Error('container exploded'));
    const { processor, dbService, set } = build(runK6Test);
    dbService.isJobDeleting.mockResolvedValue(true);
    const notify = jest.fn().mockResolvedValue(undefined);
    (
      processor as unknown as {
        jobNotificationService: { handleJobNotifications: jest.Mock };
      }
    ).jobNotificationService = { handleJobNotifications: notify };
    const queued = Object.assign(job(), { opts: { attempts: 3 } });
    Object.assign(queued.data, { jobId: 'job-1' });

    await expect(processor.process(queued)).resolves.toMatchObject({
      success: false,
      // Without it the app announces a failed run.
      error: 'Cancellation requested by user',
    });

    expect(dbService.isJobDeleting).toHaveBeenCalledWith('job-1');
    expect(runK6Test).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorDetails: 'Cancellation requested by user',
      }),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: true }),
    );
  });

  it('still retries the same crash when the job is not being deleted', async () => {
    const runK6Test = jest
      .fn()
      .mockRejectedValue(new Error('container exploded'));
    const { processor } = build(runK6Test);
    const queued = Object.assign(job(), { opts: { attempts: 3 } });
    Object.assign(queued.data, { jobId: 'job-1' });

    await expect(processor.process(queued)).rejects.toThrow(
      'container exploded',
    );
  });

  it('records a RunInterruptedError as the restart (error status) and sends no alert', async () => {
    const runK6Test = jest
      .fn()
      .mockRejectedValue(
        new RunInterruptedError('Interrupted by worker restart'),
      );
    const { processor, usage, set } = build(runK6Test);
    const notify = jest.fn().mockResolvedValue(undefined);
    (
      processor as unknown as {
        jobNotificationService: { handleJobNotifications: jest.Mock };
      }
    ).jobNotificationService = { handleJobNotifications: notify };
    const queued = job();
    Object.assign(queued.data, { jobId: 'job-1' });

    await expect(processor.process(queued)).rejects.toBeInstanceOf(
      RunInterruptedError,
    );

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorDetails: 'Interrupted by worker restart',
      }),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: true }),
    );
    expect(usage.completeRunWithUsage).not.toHaveBeenCalled();
  });

  it('never records a post-run save failure as a cancellation, whatever its message says', async () => {
    const runK6Test = jest.fn().mockResolvedValue({
      success: true,
      timedOut: false,
      runId: 'run-id',
      durationMs: 4000,
      billableMs: 4000,
      billingVirtualUsers: 1,
      summary: {},
      thresholdsPassed: true,
      error: null,
    });
    const { processor, usage, set } = build(runK6Test);
    usage.completeRunWithUsage.mockRejectedValueOnce(
      new Error('statement cancelled by timeout'),
    );
    const queued = Object.assign(job(), { opts: { attempts: 3 } });

    await expect(processor.process(queued)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    expect(runK6Test).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalledWith(
      expect.objectContaining({
        errorDetails: 'Cancellation requested by user',
      }),
    );
  });

  it('locks a job for five minutes so a crashed worker releases its run quickly', () => {
    expect(
      Reflect.getMetadata('bullmq:worker_metadata', K6ExecutionProcessor),
    ).toMatchObject({ lockDuration: 300_000 });
  });

  it('creates no usage receipt when the run fails before any container started', async () => {
    const runK6Test = jest
      .fn()
      .mockRejectedValue(new Error('Max concurrent k6 runs reached: 1'));
    const { processor, usage, set } = build(runK6Test);
    await expect(processor.process(job())).rejects.toThrow();
    expect(usage.completeRunWithUsage).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('keeps delaying, not failing, when a worker claimed the run before the fast-fail write', async () => {
    const runK6Test = jest.fn();
    const { processor, dbService } = build(runK6Test);
    (
      processor as unknown as {
        k6ExecutionService: { hasActiveExecution: jest.Mock };
      }
    ).k6ExecutionService.hasActiveExecution = jest.fn().mockRejectedValue(
      Object.assign(new Error('Unable to verify Kubernetes execution state'), {
        fastFail: true,
      }),
    );
    dbService.failRunUnlessCancelled.mockResolvedValueOnce(false);
    const delayed = jest.fn().mockResolvedValue(undefined);
    const queued = Object.assign(job(), { moveToDelayed: delayed });
    await expect(processor.process(queued)).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(dbService.failRunUnlessCancelled).toHaveBeenCalledWith(
      'run-id',
      expect.any(String),
      { onlyUnclaimed: true },
    );
    expect(delayed).toHaveBeenCalled();
    expect(runK6Test).not.toHaveBeenCalled();
  });

  it('leaves the job retryable when the failure cannot be recorded', async () => {
    const runK6Test = jest.fn();
    const { processor, dbService, set, usage } = build(runK6Test);
    (
      processor as unknown as {
        k6ExecutionService: { hasActiveExecution: jest.Mock };
      }
    ).k6ExecutionService.hasActiveExecution = jest
      .fn()
      .mockRejectedValue('Unable to verify Kubernetes execution state');
    dbService.failRunUnlessCancelled.mockRejectedValueOnce(
      new Error('database unavailable'),
    );
    const failure = processor.process(job());
    await expect(failure).rejects.toThrow(
      /Unable to verify Kubernetes execution state/,
    );
    await expect(failure).rejects.not.toBeInstanceOf(UnrecoverableError);
    expect(runK6Test).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(usage.completeRunWithUsage).not.toHaveBeenCalled();
  });

  it('charges the observed container time when a failure follows the start', async () => {
    const runK6Test = jest
      .fn()
      .mockRejectedValue(attachBillableMs(new Error('upload failed'), 30_000));
    const { processor, usage } = build(runK6Test);
    await expect(processor.process(job())).rejects.toThrow();
    expect(usage.completeRunWithUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        durationMs: 30_000,
        eventType: 'k6_execution',
      }),
      expect.any(Function),
    );
  });

  it('does not charge a returned result with no container-start evidence', async () => {
    const runK6Test = jest.fn().mockResolvedValue({
      success: false,
      timedOut: false,
      runId: 'run-id',
      durationMs: 4000,
      billableMs: 0,
      summary: null,
      thresholdsPassed: false,
      error: 'Execution cancelled',
      cancelled: true,
    });
    const { processor, usage } = build(runK6Test);
    await processor.process(job());
    expect(usage.completeRunWithUsage).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 0 }),
      expect.any(Function),
    );
    expect(usage.trackK6Execution).not.toHaveBeenCalled();
  });
});

describe('k6 execution admission', () => {
  it('does not execute or publish terminal state when another callback may still be draining', async () => {
    type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;
    const runK6Test = jest.fn();
    const updateRunStatus = jest.fn();
    const claimRunExecution = jest.fn().mockResolvedValue(false);
    const finalizeCancelledRun = jest.fn().mockResolvedValue(true);
    const processor = new K6ExecutionProcessor(
      {
        runK6Test,
        hasActiveExecution: async () => false,
      } as unknown as Dependencies[0],
      {
        claimRunExecution,
        finalizeCancelledRun,
        getTerminalRun: async () => undefined,
        updateRunStatus,
      } as unknown as Dependencies[1],
      { get: () => 'eu' } as unknown as Dependencies[2],
      {} as Dependencies[3],
      {} as Dependencies[4],
      {} as Dependencies[5],
      {} as Dependencies[6],
      {} as Dependencies[7],
    );
    const result = await processor.process({
      data: {
        runId: 'run-id',
        location: 'eu',
        organizationId: 'org-1',
        projectId: 'proj-1',
      },
    } as never);
    expect(result).toMatchObject({
      success: false,
      error: 'Cancellation requested by user',
    });
    expect(claimRunExecution).toHaveBeenCalledWith('run-id', {
      organizationId: 'org-1',
      projectId: 'proj-1',
    });
    expect(finalizeCancelledRun).toHaveBeenCalledWith('run-id');
    expect(runK6Test).not.toHaveBeenCalled();
    expect(updateRunStatus).not.toHaveBeenCalled();
  });
});

describe('k6 interrupted completion with a summary on hand', () => {
  it('stores a run killed after its summary was extracted as an error, not a threshold failure', async () => {
    const result = {
      success: false,
      interrupted: true,
      timedOut: false,
      durationMs: 61000,
      billableMs: 61000,
      billingVirtualUsers: 10,
      thresholdsPassed: false,
      error: 'Interrupted by worker restart',
      summary: { metrics: { vus_max: { max: 10 } } },
    };
    const transactionSet = jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(undefined),
    });
    const values = jest.fn().mockResolvedValue(undefined);
    const tx = {
      query: {
        k6PerformanceRuns: {
          findFirst: jest.fn().mockResolvedValue(undefined),
        },
      },
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            for: jest.fn().mockResolvedValue([{ id: 'test-id' }]),
          }),
        }),
      }),
      insert: jest.fn().mockReturnValue({ values }),
      update: jest.fn().mockReturnValue({ set: transactionSet }),
    };
    const db = {
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue(undefined),
        }),
      }),
      execute: jest
        .fn()
        .mockResolvedValue([{ supports_browser: true, supports_k6: true }]),
    };
    const usage = {
      shouldBlockExecution: jest.fn().mockResolvedValue({ blocked: false }),
      trackK6Execution: jest.fn().mockResolvedValue({ blocked: false }),
      completeRunWithUsage: jest.fn(
        async (
          _input: unknown,
          persist: (transaction: ExecutionUsageTransaction) => Promise<void>,
        ) => {
          await persist(tx as unknown as ExecutionUsageTransaction);
        },
      ),
    };
    type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;
    const processor = new K6ExecutionProcessor(
      {
        runK6Test: jest.fn().mockResolvedValue(result),
        hasActiveExecution: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[0],
      {
        db,
        getTerminalRun: jest.fn().mockResolvedValue(undefined),
        claimRunExecution: jest.fn().mockResolvedValue(true),
        isJobDeleting: jest.fn().mockResolvedValue(false),
        finalizeCancelledRun: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[1],
      { get: () => 'eu' } as unknown as Dependencies[2],
      {} as Dependencies[3],
      usage as unknown as Dependencies[4],
      {} as Dependencies[5],
      {
        isCancelled: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[6],
      {
        updateRequirementCoverageAfterRun: jest.fn(),
      } as unknown as Dependencies[7],
    );

    await processor.process({
      id: 'queue-id',
      data: {
        runId: 'run-id',
        testId: 'test-id',
        organizationId: 'org-id',
        projectId: 'project-id',
        script: '',
        tests: [],
      },
    } as unknown as Job<K6ExecutionTask>);

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorDetails: 'Interrupted by worker restart',
      }),
    );
    expect(transactionSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorDetails: 'Interrupted by worker restart',
      }),
    );
  });
});

describe('k6 result text of a job deleted mid-run', () => {
  it('says the job was deleted, while the run row keeps the cancellation marker', async () => {
    const values = jest.fn().mockResolvedValue(undefined);
    const transactionSet = jest
      .fn()
      .mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    const tx = {
      query: {
        k6PerformanceRuns: {
          findFirst: jest.fn().mockResolvedValue(undefined),
        },
      },
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            for: jest.fn().mockResolvedValue([{ id: 'test-id' }]),
          }),
        }),
      }),
      insert: jest.fn().mockReturnValue({ values }),
      update: jest.fn().mockReturnValue({ set: transactionSet }),
    };
    const outsideSet = jest
      .fn()
      .mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    const db = {
      update: jest.fn().mockReturnValue({ set: outsideSet }),
      insert: jest.fn(),
      execute: jest
        .fn()
        .mockResolvedValue([{ supports_browser: true, supports_k6: true }]),
    };
    const usage = {
      shouldBlockExecution: jest.fn().mockResolvedValue({ blocked: false }),
      trackK6Execution: jest.fn().mockResolvedValue({ blocked: false }),
      completeRunWithUsage: jest.fn(
        async (
          _input: unknown,
          persist: (t: ExecutionUsageTransaction) => Promise<void>,
        ) => {
          await persist(tx as unknown as ExecutionUsageTransaction);
        },
      ),
    };
    type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;
    const notify = jest.fn().mockResolvedValue(undefined);
    const processor = new K6ExecutionProcessor(
      {
        runK6Test: jest.fn().mockResolvedValue({
          success: false,
          durationMs: 4000,
          billableMs: 4000,
          billingVirtualUsers: 1,
          summary: { metrics: {} },
          thresholdsPassed: false,
          error: 'thresholds crossed',
        }),
        hasActiveExecution: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[0],
      {
        db,
        getTerminalRun: jest.fn().mockResolvedValue(undefined),
        claimRunExecution: jest.fn().mockResolvedValue(true),
        isJobDeleting: jest.fn().mockResolvedValue(true),
        finalizeCancelledRun: jest.fn().mockResolvedValue(false),
        syncJobStatusFromRuns: jest.fn().mockResolvedValue(undefined),
      } as unknown as Dependencies[1],
      { get: () => 'eu' } as unknown as Dependencies[2],
      {} as Dependencies[3],
      usage as unknown as Dependencies[4],
      {} as Dependencies[5],
      {
        isCancelled: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[6],
      {
        updateRequirementCoverageAfterRun: jest.fn(),
      } as unknown as Dependencies[7],
    );
    (
      processor as unknown as {
        jobNotificationService: { handleJobNotifications: jest.Mock };
      }
    ).jobNotificationService = { handleJobNotifications: notify };
    const queued = {
      id: 'queue-id',
      data: {
        runId: 'run-id',
        testId: 'test-id',
        jobId: 'job-1',
        organizationId: 'org-id',
        projectId: 'project-id',
        script: '',
        tests: [],
      },
    } as unknown as Job<K6ExecutionTask>;

    await processor.process(queued);

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        errorDetails: 'The job was deleted while this run was in progress.',
      }),
    );
    expect(transactionSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        errorDetails: 'Cancellation requested by user',
      }),
    );
  });
});

describe('k6 requirement coverage after a run', () => {
  const passed = {
    success: true,
    durationMs: 1000,
    billableMs: 1000,
    billingVirtualUsers: 1,
    thresholdsPassed: true,
    summary: {},
  };
  async function runOnce(
    jobId: string | null,
    runK6Test: jest.Mock = jest.fn().mockResolvedValue(passed),
  ) {
    const saved = jest.fn().mockReturnValue({ where: jest.fn() });
    const tx = {
      query: { k6PerformanceRuns: { findFirst: jest.fn() } },
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            for: jest.fn().mockResolvedValue([{ id: 'test-id' }]),
          }),
        }),
      }),
      insert: jest.fn().mockReturnValue({ values: jest.fn() }),
      update: jest.fn().mockReturnValue({ set: saved }),
    };
    const db = {
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue(
            Object.assign(Promise.resolve([]), {
              execute: jest.fn().mockResolvedValue([]),
            }),
          ),
        }),
      }),
      execute: jest
        .fn()
        .mockResolvedValue([{ supports_browser: true, supports_k6: true }]),
    };
    const usage = {
      shouldBlockExecution: jest.fn().mockResolvedValue({ blocked: false }),
      trackK6Execution: jest.fn().mockResolvedValue({ blocked: false }),
      completeRunWithUsage: jest.fn(
        async (
          _input: unknown,
          persist: (transaction: ExecutionUsageTransaction) => Promise<void>,
        ) => persist(tx as unknown as ExecutionUsageTransaction),
      ),
    };
    const order: string[] = [];
    usage.completeRunWithUsage.mockImplementation(async (_i, persist) => {
      await persist(tx as unknown as ExecutionUsageTransaction);
      order.push('committed');
    });
    const updateRequirementCoverageAfterRun = jest
      .fn()
      .mockImplementation(async () => {
        order.push('coverage');
      });
    type Dependencies = ConstructorParameters<typeof K6ExecutionProcessor>;
    const processor = new K6ExecutionProcessor(
      {
        runK6Test,
        hasActiveExecution: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[0],
      {
        db,
        getTerminalRun: jest.fn().mockResolvedValue(undefined),
        claimRunExecution: jest.fn().mockResolvedValue(true),
        isJobDeleting: jest.fn().mockResolvedValue(false),
        finalizeCancelledRun: jest.fn().mockResolvedValue(false),
        syncJobStatusFromRuns: jest.fn().mockResolvedValue(undefined),
      } as unknown as Dependencies[1],
      { get: () => 'eu' } as unknown as Dependencies[2],
      {
        handleJobNotifications: jest.fn().mockResolvedValue(undefined),
      } as unknown as Dependencies[3],
      usage as unknown as Dependencies[4],
      {} as Dependencies[5],
      {
        isCancelled: jest.fn().mockResolvedValue(false),
      } as unknown as Dependencies[6],
      { updateRequirementCoverageAfterRun } as unknown as Dependencies[7],
    );
    const data = {
      runId: 'run-id',
      testId: 'test-id',
      organizationId: 'org-id',
      projectId: 'project-id',
      script: '',
      tests: [],
      ...(jobId ? { jobId } : {}),
    };
    await processor.process({
      id: 'queue-id',
      data,
    } as unknown as Job<K6ExecutionTask>);
    // The alert saved in the same write as the final status, if any.
    const { metadata } = saved.mock.calls[0][0] as { metadata?: SQL };
    const json = metadata
      ? new PgDialect()
          .sqlToQuery(metadata)
          .params.find((param) => String(param).includes('finalStatus'))
      : undefined;
    const owed = json
      ? (JSON.parse(json as string) as Record<string, unknown>)
      : undefined;
    return { updateRequirementCoverageAfterRun, order, owed };
  }

  it('refreshes coverage after the terminal status commits for a job run', async () => {
    const { updateRequirementCoverageAfterRun, order } =
      await runOnce('job-id');
    expect(updateRequirementCoverageAfterRun).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-id',
        organizationId: 'org-id',
        projectId: 'project-id',
      }),
      'run-id',
    );
    expect(order).toEqual(['committed', 'coverage']);
  });

  it('does not touch coverage for a single-test or playground run', async () => {
    const { updateRequirementCoverageAfterRun } = await runOnce(null);
    expect(updateRequirementCoverageAfterRun).not.toHaveBeenCalled();
  });

  it.each([
    ['a pass', passed, { finalStatus: 'passed', passedTests: 1 }],
    [
      'a failed threshold',
      {
        ...passed,
        success: false,
        error: '1 threshold crossed',
        reportUrl: 'https://s3/r',
      },
      {
        finalStatus: 'failed',
        passedTests: 0,
        withReason: true,
        hasReport: true,
      },
    ],
    [
      'a timeout',
      { ...passed, success: false, timedOut: true, error: 'timed out' },
      { finalStatus: 'timeout', withReason: true },
    ],
    ['a cancelled run', { ...passed, success: false, cancelled: true }, null],
    [
      'an interrupted run',
      { ...passed, success: false, interrupted: true },
      null,
    ],
  ])(
    'saves the owed alert with the final status of %s',
    async (_name, result, expected) => {
      const { owed } = await runOnce(
        'job-id',
        jest.fn().mockResolvedValue(result),
      );
      if (expected) expect(owed).toMatchObject({ jobType: 'k6', ...expected });
      else expect(owed).toBeUndefined();
    },
  );

  it('owes no alert for a single-test run', async () => {
    expect((await runOnce(null)).owed).toBeUndefined();
  });
});
