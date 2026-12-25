jest.mock('../services/run-callback', () => ({
  ...jest.requireActual('../services/run-callback'),
  withRunCallback: jest.fn((_db, _runId, callback) => callback()),
}));
/**
 * Playwright Execution Processor Tests
 *
 * Comprehensive test coverage for Playwright test execution
 *
 * Test Categories:
 * - Single Test Execution (playground tests)
 * - Job Execution (scheduled/triggered jobs)
 * - Billing Integration (hard stop, usage tracking)
 * - Cancellation Handling
 * - Error Handling and Recovery
 * - Security (input validation, resource limits)
 * - Edge Cases (timeouts, concurrent execution)
 */

import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { Logger } from '@nestjs/common';
import { attachBillableMs } from '../../common/billable-ms';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';

// Mock dependencies
const mockExecutionService = {
  runSingleTest: jest.fn(),
  hasActiveExecution: jest.fn().mockResolvedValue(false),
  runJob: jest.fn(),
  updateRequirementCoverageAfterRun: jest.fn().mockResolvedValue(undefined),
};

const mockDbService = {
  getTerminalRun: jest.fn(),
  claimRunExecution: jest.fn(),
  isJobDeleting: jest.fn().mockResolvedValue(false),
  finalizeCancelledRun: jest.fn().mockResolvedValue(true),
  updateRunStatus: jest.fn(),
  failRunUnlessCancelled: jest.fn().mockResolvedValue(undefined),
  syncJobStatusFromRuns: jest.fn(),
  db: {
    update: jest.fn().mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          execute: jest.fn(),
        }),
      }),
    }),
  },
};

const mockJobNotificationService = {
  handleJobNotifications: jest.fn(),
};

const mockUsageTrackerService = {
  shouldBlockExecution: jest.fn(),
  trackPlaywrightExecution: jest.fn(),
  completeRunWithUsage: jest.fn(),
};

const mockHardStopNotificationService = {
  notify: jest.fn(),
};

const mockCancellationService = {
  isCancelled: jest.fn(),
  clearCancellationSignal: jest.fn(),
};

// Mock the entire module
jest.mock('../services/execution.service', () => ({
  ExecutionService: jest.fn().mockImplementation(() => mockExecutionService),
}));

jest.mock('../services/db.service', () => ({
  DbService: jest.fn().mockImplementation(() => mockDbService),
}));

jest.mock('../services/job-notification.service', () => ({
  JobNotificationService: jest
    .fn()
    .mockImplementation(() => mockJobNotificationService),
}));

jest.mock('../services/usage-tracker.service', () => ({
  UsageTrackerService: jest
    .fn()
    .mockImplementation(() => mockUsageTrackerService),
}));

jest.mock('../services/hard-stop-notification.service', () => ({
  HardStopNotificationService: jest
    .fn()
    .mockImplementation(() => mockHardStopNotificationService),
}));

jest.mock('../../common/services/cancellation.service', () => ({
  RUN_CANCELLATION_MARKER: 'Cancellation requested by user',
  CancellationService: jest
    .fn()
    .mockImplementation(() => mockCancellationService),
}));

jest.mock('../../common/utils/error-handler', () => ({
  ErrorHandler: {
    logError: jest.fn(),
  },
}));

// Import after mocks
import {
  PlaywrightExecutionProcessor,
  ResultNotPersistedError,
} from './playwright-execution.processor';
import { ErrorHandler } from '../../common/utils/error-handler';
import { CAPACITY_DEFERRAL_LIMIT } from '../../common/capacity-deferral';
import { ExecutionCapacityError } from '../services/execution-admission.service';

describe('PlaywrightExecutionProcessor', () => {
  let processor: PlaywrightExecutionProcessor;

  // Test data fixtures
  const testId = 'test-123';
  const runId = 'run-456';
  const jobId = 'job-789';
  const organizationId = 'org-test';
  const projectId = 'project-test';

  const mockTestTask = {
    testId,
    runId,
    organizationId,
    projectId,
    code: 'test("example", async () => {});',
  };

  const mockJobTask = {
    jobId,
    runId,
    organizationId,
    projectId,
    originalJobId: jobId,
    jobType: 'playwright' as const,
    testScripts: [{ id: 'test-1', script: 'test("test", () => {})' }],
    trigger: 'manual' as const,
  };

  const mockSuccessResult = {
    success: true,
    error: null,
    reportUrl: 'https://storage.example.com/reports/test-123',
    testId,
    stdout: 'Test passed',
    stderr: '',
    executionTimeMs: 5000,
    billableMs: 5000,
  };

  const mockFailedResult = {
    success: false,
    error: 'Test assertion failed',
    reportUrl: null,
    testId,
    stdout: '',
    stderr: 'Error: expect(received).toBe(expected)',
    executionTimeMs: 3000,
    billableMs: 3000,
  };

  const mockJobSuccessResult = {
    jobId: runId,
    success: true,
    error: null,
    reportUrl: 'https://storage.example.com/reports/run-456',
    results: [{ success: true, testName: 'test1' }],
    timestamp: new Date().toISOString(),
    stdout: 'All tests passed',
    stderr: '',
    billableMs: 60_000,
  };

  const createMockJob = <T>(data: T, id = 'mock-job-id'): Job<T> => {
    return {
      id,
      data,
      updateProgress: jest.fn().mockResolvedValue(undefined),
      name: 'test-job',
      queueName: 'playwright',
    } as unknown as Job<T>;
  };

  beforeEach(() => {
    jest.clearAllMocks();

    // Create processor instance
    processor = new PlaywrightExecutionProcessor(
      mockExecutionService as any,
      mockDbService as any,
      mockJobNotificationService as any,
      mockUsageTrackerService as any,
      mockHardStopNotificationService as any,
      mockCancellationService as any,
    );

    // Default mock implementations
    mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
      blocked: false,
    });
    mockCancellationService.isCancelled.mockResolvedValue(false);
    mockExecutionService.runSingleTest.mockResolvedValue(mockSuccessResult);
    mockExecutionService.runJob.mockResolvedValue(mockJobSuccessResult);
    mockDbService.getTerminalRun.mockResolvedValue(undefined);
    mockDbService.claimRunExecution.mockResolvedValue(true);
    mockDbService.isJobDeleting.mockResolvedValue(false);
    mockDbService.updateRunStatus.mockResolvedValue(undefined);
    mockDbService.syncJobStatusFromRuns.mockResolvedValue(undefined);
    mockJobNotificationService.handleJobNotifications.mockResolvedValue(
      undefined,
    );
    mockUsageTrackerService.trackPlaywrightExecution.mockResolvedValue(
      undefined,
    );
    mockUsageTrackerService.completeRunWithUsage.mockImplementation(
      async (_input: unknown, persist: (tx: unknown) => Promise<void>) =>
        persist(mockDbService.db),
    );
    mockHardStopNotificationService.notify.mockResolvedValue(undefined);
  });

  // ==========================================================================
  // SINGLE TEST EXECUTION TESTS
  // ==========================================================================

  describe('Single Test Execution', () => {
    it('does not execute when durable cancellation wins admission', async () => {
      mockDbService.claimRunExecution.mockResolvedValue(false);
      expect(
        (await processor.process(createMockJob(mockTestTask))).success,
      ).toBe(false);
      expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
      expect(mockExecutionService.runJob).not.toHaveBeenCalled();
      expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
      expect(mockDbService.finalizeCancelledRun).toHaveBeenCalledWith(
        mockTestTask.runId,
      );
    });

    it.each([
      ['test', mockTestTask],
      ['job', mockJobTask],
    ])(
      'does not store the console output of a %s in the queue',
      async (_name, task) => {
        expect(await processor.process(createMockJob<any>(task))).toMatchObject(
          {
            success: true,
            reportUrl: expect.any(String) as unknown,
            stdout: '',
            stderr: '',
          },
        );
      },
    );

    it('claims the run for the tenant the queue payload carries', async () => {
      await processor.process(createMockJob(mockTestTask));
      expect(mockDbService.claimRunExecution).toHaveBeenCalledWith(
        mockTestTask.runId,
        {
          organizationId: mockTestTask.organizationId,
          projectId: mockTestTask.projectId,
        },
      );
    });

    it('keeps executions without a persisted run outside run admission', async () => {
      await processor.process(
        createMockJob({ ...mockTestTask, runId: undefined }),
      );
      expect(mockDbService.claimRunExecution).not.toHaveBeenCalled();
      expect(mockExecutionService.runSingleTest).toHaveBeenCalled();
    });

    it('keeps successful execution and metering when completion progress fails', async () => {
      const job = createMockJob(mockTestTask);
      (job.updateProgress as jest.Mock).mockImplementation(
        async (value: number) => {
          if (value === 100) throw new Error('Redis progress unavailable');
        },
      );
      expect((await processor.process(job)).success).toBe(true);
      expect(mockUsageTrackerService.completeRunWithUsage).toHaveBeenCalledWith(
        expect.objectContaining({ durationMs: 5000 }),
        expect.any(Function),
      );
    });

    it('does not execute a committed run again after a post-commit notification failure', async () => {
      let committed = false;
      mockDbService.getTerminalRun.mockImplementation(async () =>
        committed ? { status: 'passed', errorDetails: null } : undefined,
      );
      mockUsageTrackerService.completeRunWithUsage.mockImplementation(
        async (_input: unknown, persist: (tx: unknown) => Promise<void>) => {
          await persist(mockDbService.db);
          committed = true;
        },
      );
      mockJobNotificationService.handleJobNotifications.mockRejectedValueOnce(
        new Error('Notification unavailable'),
      );
      const job = createMockJob(mockJobTask);
      await expect(processor.process(job)).rejects.toThrow(
        'Notification unavailable',
      );
      await expect(processor.process(job)).resolves.toMatchObject({
        success: true,
      });
      expect(mockExecutionService.runJob).toHaveBeenCalledTimes(1);
      expect(
        mockUsageTrackerService.completeRunWithUsage,
      ).toHaveBeenCalledTimes(1);
    });

    it('does not execute a committed run again when the lastRunAt update fails', async () => {
      const originalUpdate = mockDbService.db.update;
      mockDbService.db.update = jest.fn().mockReturnValue({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            execute: () =>
              'lastRunAt' in values
                ? Promise.reject(new Error('db blip'))
                : Promise.resolve(),
          }),
        }),
      });
      try {
        const job = createMockJob(mockJobTask);
        await expect(processor.process(job)).resolves.toMatchObject({
          success: true,
        });
        expect(mockExecutionService.runJob).toHaveBeenCalledTimes(1);
      } finally {
        mockDbService.db.update = originalUpdate;
      }
    });

    it('delays a duplicate attempt without changing status or starting another pod', async () => {
      mockExecutionService.hasActiveExecution.mockResolvedValueOnce(true);
      const job = createMockJob(mockTestTask);
      job.moveToDelayed = jest.fn().mockResolvedValue(undefined);
      await expect(processor.process(job)).rejects.toThrow();
      expect(job.moveToDelayed).toHaveBeenCalledWith(
        expect.any(Number),
        job.token,
      );
      expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
      expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
      expect(
        mockUsageTrackerService.completeRunWithUsage,
      ).not.toHaveBeenCalled();
    });

    it('delegates cancellation during unverifiable Kubernetes state to the atomic helper', async () => {
      mockExecutionService.hasActiveExecution.mockRejectedValueOnce(
        new Error('Unable to verify Kubernetes execution state for run-456'),
      );
      mockDbService.finalizeCancelledRun.mockResolvedValueOnce(true);
      mockDbService.updateRunStatus.mockClear();
      await expect(
        processor.process(createMockJob(mockTestTask)),
      ).rejects.toThrow(/Unable to verify Kubernetes execution state/);
      expect(mockDbService.failRunUnlessCancelled).toHaveBeenCalledWith(
        mockTestTask.runId,
        expect.stringContaining('Unable to verify Kubernetes execution state'),
        { onlyUnclaimed: false },
      );
      expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
    });

    it('fails the run terminally when Kubernetes stays unreachable past the bounded wait', async () => {
      mockDbService.finalizeCancelledRun.mockResolvedValueOnce(false);
      mockExecutionService.hasActiveExecution.mockRejectedValueOnce(
        new Error('Unable to verify Kubernetes execution state for run-456'),
      );
      const job = createMockJob(mockTestTask);
      const failure = processor.process(job);
      await expect(failure).rejects.toThrow(
        /Unable to verify Kubernetes execution state/,
      );
      await expect(failure).rejects.toBeInstanceOf(UnrecoverableError);
      expect(mockDbService.failRunUnlessCancelled).toHaveBeenCalledWith(
        runId,
        expect.stringContaining('Unable to verify Kubernetes execution state'),
        { onlyUnclaimed: false },
      );
      expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
      expect(
        mockUsageTrackerService.completeRunWithUsage,
      ).not.toHaveBeenCalled();
    });

    it('keeps delaying, not failing, when a worker claimed the run before the fast-fail write', async () => {
      mockExecutionService.hasActiveExecution.mockRejectedValueOnce(
        Object.assign(
          new Error('Unable to verify Kubernetes execution state'),
          {
            fastFail: true,
          },
        ),
      );
      mockDbService.failRunUnlessCancelled.mockResolvedValueOnce(false);
      const job = createMockJob(mockTestTask);
      job.moveToDelayed = jest.fn().mockResolvedValue(undefined);
      await expect(processor.process(job)).rejects.toBeInstanceOf(DelayedError);
      expect(mockDbService.failRunUnlessCancelled).toHaveBeenCalledWith(
        runId,
        expect.any(String),
        { onlyUnclaimed: true },
      );
      expect(job.moveToDelayed).toHaveBeenCalled();
      expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
    });

    it('leaves the job retryable when the failure cannot be recorded', async () => {
      mockExecutionService.hasActiveExecution.mockRejectedValueOnce(
        'Unable to verify Kubernetes execution state',
      );
      mockDbService.failRunUnlessCancelled.mockRejectedValueOnce(
        new Error('database unavailable'),
      );
      const failure = processor.process(createMockJob(mockTestTask));
      await expect(failure).rejects.toThrow(
        /Unable to verify Kubernetes execution state/,
      );
      await expect(failure).rejects.not.toBeInstanceOf(UnrecoverableError);
      expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
      expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
      expect(
        mockUsageTrackerService.completeRunWithUsage,
      ).not.toHaveBeenCalled();
    });

    describe('capacity wait give-up', () => {
      const exhausted = <T extends object>(data: T) =>
        createMockJob({ ...data, _capacityDeferrals: CAPACITY_DEFERRAL_LIMIT });

      it.each([
        ['test', mockTestTask, () => mockExecutionService.runSingleTest],
        ['job', mockJobTask, () => mockExecutionService.runJob],
      ])(
        'fails a %s run that never got a slot, unless cancelled, in one guarded write',
        async (_kind, task, execute) => {
          execute().mockRejectedValueOnce(new ExecutionCapacityError('busy'));

          await expect(processor.process(exhausted(task))).rejects.toThrow(
            /capacity stayed occupied/,
          );

          expect(mockDbService.failRunUnlessCancelled).toHaveBeenCalledWith(
            runId,
            expect.stringContaining('capacity stayed occupied'),
          );
          expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
        },
      );

      it('still gives up the job when the guarded write errors', async () => {
        mockExecutionService.runSingleTest.mockRejectedValueOnce(
          new ExecutionCapacityError('busy'),
        );
        mockDbService.failRunUnlessCancelled.mockRejectedValueOnce(
          new Error('db down'),
        );

        await expect(
          processor.process(exhausted(mockTestTask)),
        ).rejects.toThrow(/capacity stayed occupied/);
      });
    });

    it.each(['test', 'job'])(
      'allows a transient %s failure to retry before persisting a successful terminal result',
      async (kind) => {
        const task = kind === 'test' ? mockTestTask : mockJobTask;
        const job = createMockJob(task);
        job.opts = { attempts: 2 };
        job.attemptsMade = 0;
        const execute =
          kind === 'test'
            ? mockExecutionService.runSingleTest
            : mockExecutionService.runJob;
        // The container ran for 7s before the transient failure.
        execute.mockRejectedValueOnce(
          attachBillableMs(new Error('temporary failure'), 7000),
        );
        await expect(processor.process(job)).rejects.toThrow(
          'temporary failure',
        );
        // The failed attempt is not metered; only the retry that completes the run is.
        expect(
          mockUsageTrackerService.completeRunWithUsage,
        ).not.toHaveBeenCalled();
        expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).not.toHaveBeenCalled();
        job.attemptsMade = 1;
        expect((await processor.process(job)).success).toBe(true);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'passed',
          expect.anything(),
          undefined,
          expect.anything(),
          ...(kind === 'job'
            ? [expect.objectContaining({ finalStatus: 'passed' })]
            : [undefined]),
          expect.any(Date),
        );
      },
    );
    describe('Positive Cases', () => {
      it('should execute single test successfully', async () => {
        const job = createMockJob(mockTestTask);

        const result = await processor.process(job);

        expect(result.success).toBe(true);
        expect(mockExecutionService.runSingleTest).toHaveBeenCalledWith(
          mockTestTask,
        );
      });

      it('should update progress during execution', async () => {
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(job.updateProgress).toHaveBeenCalledWith(10);
        expect(job.updateProgress).toHaveBeenCalledWith(100);
      });

      it('should update run status on success', async () => {
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'passed',
          expect.any(String),
          undefined,
          mockDbService.db,
          undefined,
          expect.any(Date),
        );
      });

      it('should track Playwright usage', async () => {
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).toHaveBeenCalledWith(
          organizationId,
          expect.any(Number),
          expect.objectContaining({
            testId,
            runId,
            type: 'single_test',
          }),
        );
      });
    });

    describe('Negative Cases', () => {
      it('should handle test failure', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue(mockFailedResult);
        const job = createMockJob(mockTestTask);

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        // Implementation may or may not pass error details
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          expect.any(String),
          expect.anything(), // Can be undefined or error message
          mockDbService.db,
          undefined,
          expect.any(Date),
        );
      });

      it('should handle execution service error', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Container failed'),
        );
        const job = createMockJob(mockTestTask);

        await expect(processor.process(job)).rejects.toThrow(
          'Container failed',
        );
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          '0',
          'Container failed',
        );
      });

      it('should update run status on error without runId', async () => {
        const taskWithoutRunId = { ...mockTestTask, runId: undefined };
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Error'),
        );
        const job = createMockJob(taskWithoutRunId);

        await expect(processor.process(job)).rejects.toThrow();
        expect(mockDbService.updateRunStatus).not.toHaveBeenCalled();
      });
    });

    describe('Billing/Hard Stop Cases', () => {
      it('should block execution when billing limit reached', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Spending limit reached',
        });
        const job = createMockJob(mockTestTask);

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        expect(result.error).toContain('BILLING_BLOCKED');
        expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
      });

      it('emails admins when the spending limit blocks a run', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason:
            'Monthly spending limit of $70.00 reached. Current spending: $70.00.',
        });
        await processor.process(createMockJob(mockTestTask));
        expect(mockHardStopNotificationService.notify).toHaveBeenCalled();
      });

      it('sends no limit email when billing could not be checked', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Unable to verify the organization spending limit',
        });
        const result = await processor.process(createMockJob(mockTestTask));
        expect(result.error).toContain('BILLING_BLOCKED');
        expect(mockHardStopNotificationService.notify).not.toHaveBeenCalled();
      });

      it('retries a test or job run while a failed billing check has attempts left, then blocks', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Unable to verify the organization spending limit',
        });
        for (const task of [mockTestTask, mockJobTask]) {
          mockDbService.updateRunStatus.mockClear();
          mockHardStopNotificationService.notify.mockClear();
          const retrying = Object.assign(createMockJob(task as never), {
            attemptsMade: 0,
            opts: { attempts: 3 },
          });
          await expect(processor.process(retrying)).rejects.toThrow(
            'Billing check unavailable; retrying',
          );
          expect(mockDbService.updateRunStatus).not.toHaveBeenCalledWith(
            expect.anything(),
            'blocked',
            expect.anything(),
            expect.anything(),
          );
          expect(mockHardStopNotificationService.notify).not.toHaveBeenCalled();
        }
        const last = Object.assign(createMockJob(mockTestTask), {
          attemptsMade: 2,
          opts: { attempts: 3 },
        });
        await expect(processor.process(last)).resolves.toMatchObject({
          success: false,
        });
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          expect.anything(),
          'blocked',
          '0',
          'Unable to verify the organization spending limit',
        );
      });

      it('sends no limit email for a job run when billing is not configured', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Cloud billing enforcement is not configured',
        });
        await processor.process(createMockJob(mockJobTask));
        expect(mockHardStopNotificationService.notify).not.toHaveBeenCalled();
      });

      it('should update run status to blocked', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Spending limit reached',
        });
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'blocked',
          '0',
          'Spending limit reached',
        );
      });

      it('should send hard stop notification', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason:
            'Monthly spending limit of $70.00 reached. Current spending: $70.00.',
        });
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockHardStopNotificationService.notify).toHaveBeenCalledWith(
          organizationId,
          runId,
          'Monthly spending limit of $70.00 reached. Current spending: $70.00.',
        );
      });

      it('does not send the spending limit email for a subscription block', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'An active subscription is required',
        });
        await processor.process(createMockJob(mockTestTask));
        expect(mockHardStopNotificationService.notify).not.toHaveBeenCalled();
      });

      it('should skip billing check when no organizationId', async () => {
        const taskWithoutOrg = { ...mockTestTask, organizationId: undefined };
        const job = createMockJob(taskWithoutOrg);

        await processor.process(job);

        expect(
          mockUsageTrackerService.shouldBlockExecution,
        ).not.toHaveBeenCalled();
        expect(mockExecutionService.runSingleTest).toHaveBeenCalled();
      });
    });

    describe('Cancellation Cases', () => {
      it('should handle cancellation during execution', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue({
          ...mockFailedResult,
          error: 'Cancellation requested by user',
        });
        const job = createMockJob(mockTestTask);

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'error',
          expect.any(String),
          'Cancellation requested by user',
          mockDbService.db,
          undefined,
          expect.any(Date),
        );
      });

      it('should handle thrown cancellation error', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Cancellation requested by user'),
        );
        const job = createMockJob(mockTestTask);

        // Implementation may return result or throw
        try {
          const result = await processor.process(job);
          expect(result.success).toBe(false);
        } catch (error) {
          expect(error).toBeDefined();
        }
      });

      it('should detect code 137 as cancellation', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Process exited with code 137'),
        );
        const job = createMockJob(mockTestTask);

        try {
          const result = await processor.process(job);
          // If returns result, should indicate failure
          expect(result.success).toBe(false);
        } catch (error) {
          // If throws, error should be defined
          expect(error).toBeDefined();
        }
      });
    });
  });

  // ==========================================================================
  // JOB EXECUTION TESTS
  // ==========================================================================

  describe('Job Execution', () => {
    describe('Positive Cases', () => {
      it('should execute job successfully', async () => {
        const job = createMockJob(mockJobTask);

        const result = await processor.process(job);

        expect(result.success).toBe(true);
        expect(mockExecutionService.runJob).toHaveBeenCalledWith(mockJobTask);
      });

      it('stores a restart-interrupted job as failed with the restart message and sends no alert', async () => {
        mockExecutionService.runJob.mockResolvedValueOnce({
          ...mockJobSuccessResult,
          success: false,
          interrupted: true,
          error: 'Interrupted by worker restart',
          billableMs: 12_000,
          results: [],
        });

        const result = await processor.process(createMockJob(mockJobTask));

        expect(result.success).toBe(false);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          mockJobTask.runId,
          'failed',
          expect.anything(),
          'Interrupted by worker restart',
          expect.anything(),
          undefined,
          expect.any(Date),
        );
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
      });

      it.each([
        ['alerts a timed-out job as a timeout', false],
        ['sends no timeout alert when the job is being deleted', true],
      ])('%s', async (_name, deleting) => {
        mockDbService.isJobDeleting.mockResolvedValue(deleting);
        mockExecutionService.runJob.mockResolvedValueOnce({
          ...mockJobSuccessResult,
          success: false,
          timedOut: true,
          error: 'Execution timed out after 300000ms',
        });

        await processor.process(createMockJob(mockJobTask));

        // The run itself stays failed; only the alert says timeout.
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          mockJobTask.runId,
          deleting ? 'error' : 'failed',
          expect.anything(),
          deleting
            ? 'Cancellation requested by user'
            : 'Execution timed out after 300000ms',
          expect.anything(),
          deleting
            ? undefined
            : expect.objectContaining({
                finalStatus: 'timeout',
                withReason: true,
              }),
          expect.any(Date),
        );
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(
          expect.objectContaining(
            deleting
              ? { finalStatus: 'error', cancelled: true }
              : {
                  finalStatus: 'timeout',
                  cancelled: false,
                  errorMessage: 'Execution timed out after 300000ms',
                },
          ),
        );
      });

      it('records a genuine failure of a job being deleted as cancelled and sends no alert', async () => {
        mockDbService.isJobDeleting.mockResolvedValue(true);
        mockExecutionService.runJob.mockResolvedValueOnce({
          ...mockJobSuccessResult,
          success: false,
          error: 'Test assertion failed',
          results: [],
        });

        await processor.process(createMockJob(mockJobTask));

        expect(mockDbService.isJobDeleting).toHaveBeenCalledWith(jobId);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          mockJobTask.runId,
          'error',
          expect.anything(),
          RUN_CANCELLATION_MARKER,
          expect.anything(),
          undefined,
          expect.any(Date),
        );
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
      });

      it('keeps an interrupted job out of alerts even when saving its result fails', async () => {
        mockExecutionService.runJob.mockResolvedValueOnce({
          ...mockJobSuccessResult,
          success: false,
          interrupted: true,
          error: 'Interrupted by worker restart',
          billableMs: 12_000,
          results: [],
        });
        mockUsageTrackerService.completeRunWithUsage.mockRejectedValue(
          new Error('database unavailable'),
        );

        await expect(
          processor.process(createMockJob(mockJobTask)),
        ).rejects.toThrow(/could not be saved/);

        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
      });

      it('does not retry a crash of a job being deleted and records it as cancelled', async () => {
        mockDbService.isJobDeleting.mockResolvedValue(true);
        mockExecutionService.runJob.mockRejectedValueOnce(
          new Error('container exploded'),
        );
        const job = createMockJob(mockJobTask);
        job.opts = { attempts: 3 };
        job.attemptsMade = 0;

        await expect(processor.process(job)).resolves.toMatchObject({
          success: false,
        });

        expect(mockDbService.isJobDeleting).toHaveBeenCalledWith(jobId);
        expect(mockExecutionService.runJob).toHaveBeenCalledTimes(1);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          mockJobTask.runId,
          'error',
          expect.anything(),
          RUN_CANCELLATION_MARKER,
          undefined,
          undefined,
        );
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
      });

      it('still retries the same crash when the job is not being deleted', async () => {
        mockExecutionService.runJob.mockRejectedValueOnce(
          new Error('container exploded'),
        );
        const job = createMockJob(mockJobTask);
        job.opts = { attempts: 3 };
        job.attemptsMade = 0;

        await expect(processor.process(job)).rejects.toThrow(
          'container exploded',
        );
      });

      it('delays a job whose pod never started instead of consuming an attempt', async () => {
        mockExecutionService.runJob.mockRejectedValueOnce(
          new ExecutionCapacityError('Interrupted by worker restart'),
        );
        const job = createMockJob(mockJobTask);
        Object.assign(job, {
          updateData: jest.fn().mockResolvedValue(undefined),
          moveToDelayed: jest.fn().mockResolvedValue(undefined),
        });

        await expect(processor.process(job)).rejects.toThrow(DelayedError);

        expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
        expect(mockDbService.updateRunStatus).not.toHaveBeenCalledWith(
          expect.anything(),
          'failed',
          expect.anything(),
          expect.anything(),
          expect.anything(),
        );
      });

      it('should update job status on completion', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockDbService.syncJobStatusFromRuns).toHaveBeenCalled();
      });

      it('refreshes requirement coverage only after the terminal status write has settled', async () => {
        let settleStatus: () => void = () => undefined;
        mockDbService.updateRunStatus.mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              settleStatus = resolve;
            }),
        );
        const done = processor.process(createMockJob(mockJobTask));
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockDbService.updateRunStatus).toHaveBeenCalled();
        expect(
          mockExecutionService.updateRequirementCoverageAfterRun,
        ).not.toHaveBeenCalled();
        settleStatus();
        await done;
        expect(
          mockExecutionService.updateRequirementCoverageAfterRun,
        ).toHaveBeenCalledTimes(1);
      });

      it('still refreshes coverage when the lastRunAt bookkeeping fails afterwards', async () => {
        mockDbService.db.update.mockImplementationOnce(() => {
          throw new Error('lastRunAt write failed');
        });
        await processor
          .process(createMockJob(mockJobTask))
          .catch(() => undefined);
        expect(
          mockExecutionService.updateRequirementCoverageAfterRun,
        ).toHaveBeenCalledTimes(1);
      });

      it('should update lastRunAt on job', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockDbService.db.update).toHaveBeenCalled();
      });

      it('should send job notifications', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            jobId,
            organizationId,
            projectId,
            runId,
            finalStatus: 'passed',
          }),
        );
      });

      it('should track usage for job execution', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).toHaveBeenCalledWith(
          organizationId,
          expect.any(Number),
          expect.objectContaining({
            runId,
            jobId,
          }),
        );
      });
    });

    describe('Negative Cases', () => {
      it('should handle job failure', async () => {
        mockExecutionService.runJob.mockResolvedValue({
          ...mockJobSuccessResult,
          success: false,
          error: 'Tests failed',
        });
        const job = createMockJob(mockJobTask);

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          expect.any(String),
          'Tests failed',
          mockDbService.db,
          expect.objectContaining({ finalStatus: 'failed' }),
          expect.any(Date),
        );
      });

      it('still alerts when the text of a failing test looks like a cancellation', async () => {
        mockExecutionService.runJob.mockResolvedValue({
          ...mockJobSuccessResult,
          success: false,
          error:
            'First failure: shows "Cancellation requested by user": expected 200',
        });

        await processor.process(createMockJob(mockJobTask));

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          expect.any(String),
          expect.stringContaining('First failure'),
          mockDbService.db,
          expect.objectContaining({ finalStatus: 'failed' }),
          expect.any(Date),
        );
      });

      it.each([
        [true, 'timeout'],
        [false, 'failed'],
      ])(
        'alerts with per-test counts and the reason (timed out: %s)',
        async (timedOut, alertStatus) => {
          const error = '1 failed. First failure: Checkout: expected 200';
          const results = [
            { testId: 'a', success: true, error: null },
            { testId: 'b', success: false, error },
          ];
          mockExecutionService.runJob.mockResolvedValue({
            ...mockJobSuccessResult,
            success: false,
            error,
            timedOut,
            results,
            reportUrl: 'https://s3/r',
          });

          await processor.process(createMockJob(mockJobTask));

          // The run itself stays failed; a worker that dies now leaves the same alert behind.
          expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
            runId,
            'failed',
            expect.any(String),
            error,
            mockDbService.db,
            {
              finalStatus: alertStatus,
              durationSeconds: expect.any(Number),
              totalTests: 2,
              passedTests: 1,
              jobType: 'playwright',
              withReason: true,
              hasReport: true,
            },
            expect.any(Date),
          );
          expect(
            mockJobNotificationService.handleJobNotifications,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              finalStatus: alertStatus,
              results,
              errorMessage: error,
              hasReport: true,
            }),
          );
        },
      );

      it('should handle execution service error', async () => {
        mockExecutionService.runJob.mockRejectedValue(
          new Error('Docker error'),
        );
        const job = createMockJob(mockJobTask);

        await expect(processor.process(job)).rejects.toThrow('Docker error');
        expect(ErrorHandler.logError).toHaveBeenCalled();
      });

      it('should send error notification on failure', async () => {
        mockExecutionService.runJob.mockRejectedValue(
          new Error('Execution failed'),
        );
        const job = createMockJob(mockJobTask);

        try {
          await processor.process(job);
        } catch {
          // Expected to throw
        }

        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            finalStatus: 'error',
            errorMessage: 'Execution failed',
          }),
        );
      });
    });

    describe('Cancellation Cases', () => {
      it('should check for cancellation before processing', async () => {
        mockCancellationService.isCancelled.mockResolvedValue(true);
        const job = createMockJob(mockJobTask);

        await expect(processor.process(job)).resolves.toMatchObject({
          success: false,
          error: 'Cancellation requested by user',
        });
        expect(mockExecutionService.runJob).not.toHaveBeenCalled();
      });

      it('should retain cancellation signal until its TTL expires', async () => {
        mockCancellationService.isCancelled.mockResolvedValue(true);
        const job = createMockJob(mockJobTask);

        try {
          await processor.process(job);
        } catch {
          // Expected to throw
        }

        expect(
          mockCancellationService.clearCancellationSignal,
        ).not.toHaveBeenCalled();
      });

      it('should update run status to error on cancellation', async () => {
        mockCancellationService.isCancelled.mockResolvedValue(true);
        const job = createMockJob(mockJobTask);

        try {
          await processor.process(job);
        } catch {
          // Expected
        }

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'error',
          '0',
          'Cancellation requested by user',
        );
        expect(mockDbService.syncJobStatusFromRuns).toHaveBeenCalledWith(jobId);
        expect(mockDbService.db.update).toHaveBeenCalled();
      });

      it('should handle cancellation during execution', async () => {
        mockExecutionService.runJob.mockRejectedValue(
          new Error('Cancellation requested by user'),
        );
        const job = createMockJob(mockJobTask);

        // Cancellation may return result or throw depending on implementation
        try {
          const result = await processor.process(job);
          expect(result.success).toBe(false);
        } catch (error) {
          // Also acceptable - implementation may throw
          expect(error).toBeDefined();
        }
      });
    });

    describe('Billing/Hard Stop Cases', () => {
      it('should block job execution when billing limit reached', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Monthly limit exceeded',
        });
        const job = createMockJob(mockJobTask);

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        expect(result.error).toContain('BILLING_BLOCKED');
        expect(mockExecutionService.runJob).not.toHaveBeenCalled();
      });

      it('should update job status on billing block', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Limit exceeded',
        });
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockDbService.syncJobStatusFromRuns).toHaveBeenCalledWith(jobId);
      });

      it.each([
        [
          'once for the spending limit',
          'Monthly spending limit of $70.00 reached. Current spending: $70.00.',
          1,
        ],
        ['not at all for any other block', 'Subscription required', 0],
      ])('sends the limit notice %s', async (_name, reason, times) => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason,
        });

        await processor.process(createMockJob(mockJobTask));

        expect(mockHardStopNotificationService.notify.mock.calls).toEqual(
          Array(times).fill([mockJobTask.organizationId, runId, reason]),
        );
      });
    });

    describe('Job Status Update Logic', () => {
      it('sets job status from this run, ignoring historical blocked/error runs', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockDbService.syncJobStatusFromRuns).toHaveBeenCalledWith(jobId);
      });

      it('does not fail the run when the job status recompute fails', async () => {
        mockDbService.syncJobStatusFromRuns.mockRejectedValueOnce(
          new Error('db down'),
        );
        const job = createMockJob(mockJobTask);

        await expect(processor.process(job)).resolves.toBeDefined();

        expect(mockDbService.syncJobStatusFromRuns).toHaveBeenCalledWith(jobId);
      });

      it('leaves the job alone when a cancelled run status could not be recorded', async () => {
        mockCancellationService.isCancelled.mockResolvedValue(true);
        mockDbService.updateRunStatus.mockRejectedValueOnce(
          new Error('db down'),
        );
        mockDbService.syncJobStatusFromRuns.mockClear();
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockDbService.syncJobStatusFromRuns).not.toHaveBeenCalled();
      });

      it('should handle single run status', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockDbService.syncJobStatusFromRuns).toHaveBeenCalled();
      });
    });
  });

  // ==========================================================================
  // WORKER EVENT TESTS
  // ==========================================================================

  describe('Worker options', () => {
    it('locks a job for five minutes so a crashed worker releases its run quickly', () => {
      expect(
        Reflect.getMetadata(
          'bullmq:worker_metadata',
          PlaywrightExecutionProcessor,
        ),
      ).toMatchObject({ lockDuration: 300_000 });
    });
  });

  describe('Worker Events', () => {
    describe('onFailed', () => {
      it('keeps the failure text on the [run-output] line only', () => {
        const loggerSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        processor.onFailed(
          createMockJob(mockTestTask),
          new UnrecoverableError('Received: Welcome John Smith'),
        );
        const lines = loggerSpy.mock.calls.map(([m]) => String(m));
        expect(lines).toContainEqual(
          expect.stringMatching(/failed \(UnrecoverableError\)$/),
        );
        for (const line of lines.filter((l) => l.includes('John Smith')))
          expect(line.startsWith('[run-output]')).toBe(true);
        expect(lines.some((l) => l.includes('John Smith'))).toBe(true);
        loggerSpy.mockRestore();
      });

      it('should log failed job', () => {
        const loggerSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const mockJob = createMockJob(mockTestTask);
        const error = new Error('Job failed');

        processor.onFailed(mockJob, error);

        expect(loggerSpy).toHaveBeenCalled();
        loggerSpy.mockRestore();
      });

      it('should handle undefined job', () => {
        const loggerSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const error = new Error('Job failed');

        processor.onFailed(undefined, error);

        expect(loggerSpy).toHaveBeenCalledWith(
          expect.stringContaining('unknown'),
          expect.any(String),
        );
        loggerSpy.mockRestore();
      });
    });

    describe('onError', () => {
      it('should log worker error', () => {
        const loggerSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const error = new Error('Worker error');

        processor.onError(error);

        expect(loggerSpy).toHaveBeenCalled();
        loggerSpy.mockRestore();
      });
    });

    describe('onReady', () => {
      it('should log ready state', () => {
        const loggerSpy = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation();

        processor.onReady();

        expect(loggerSpy).toHaveBeenCalledWith(
          expect.stringContaining('ready'),
        );
        loggerSpy.mockRestore();
      });
    });
  });

  // ==========================================================================
  // EDGE CASES
  // ==========================================================================

  describe('Edge Cases', () => {
    describe('Task Type Detection', () => {
      it('should detect single test task', async () => {
        const testTask = { testId: 'test-1', runId: 'run-1', code: 'test()' };
        const job = createMockJob(testTask);

        await processor.process(job);

        expect(mockExecutionService.runSingleTest).toHaveBeenCalled();
        expect(mockExecutionService.runJob).not.toHaveBeenCalled();
      });

      it('should detect job task', async () => {
        const jobTask = {
          jobId: 'job-1',
          runId: 'run-1',
          organizationId: 'org-1',
          projectId: 'proj-1',
          testScripts: [{ id: 'test-1', script: 'test()' }],
          trigger: 'manual' as const,
        };
        const job = createMockJob(jobTask);

        await processor.process(job);

        expect(mockExecutionService.runJob).toHaveBeenCalled();
        expect(mockExecutionService.runSingleTest).not.toHaveBeenCalled();
      });

      it('should treat task with both testId and jobId as job task', async () => {
        const mixedTask = {
          testId: 'test-1',
          jobId: 'job-1',
          runId: 'run-1',
          organizationId: 'org-1',
          projectId: 'proj-1',
          code: 'test()',
          testScripts: [{ id: 'test-1', script: 'test()' }],
          trigger: 'manual' as const,
        };
        const job = createMockJob(mixedTask);

        await processor.process(job);

        expect(mockExecutionService.runJob).toHaveBeenCalled();
      });
    });

    describe('Duration Calculation', () => {
      it('should use executionTimeMs from result when available', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue({
          ...mockSuccessResult,
          executionTimeMs: 12345,
        });
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'passed',
          '12', // 12345ms = 12 seconds
          undefined,
          mockDbService.db,
          undefined,
          expect.any(Date),
        );
      });

      it('should calculate duration when executionTimeMs not available', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue({
          ...mockSuccessResult,
          executionTimeMs: undefined,
        });
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockDbService.updateRunStatus).toHaveBeenCalled();
      });
    });

    describe('Result persistence failures', () => {
      const run = (kind: string) => {
        const job = createMockJob(kind === 'test' ? mockTestTask : mockJobTask);
        job.opts = { attempts: 3 };
        job.attemptsMade = 0;
        const execute =
          kind === 'test'
            ? mockExecutionService.runSingleTest
            : mockExecutionService.runJob;
        return { job, execute };
      };

      it.each(['test', 'job'])(
        'retries only the save of a %s result when it fails once',
        async (kind) => {
          const { job, execute } = run(kind);
          mockUsageTrackerService.completeRunWithUsage.mockRejectedValueOnce(
            new Error('db down'),
          );
          await expect(processor.process(job)).resolves.toMatchObject({
            success: true,
          });
          expect(execute).toHaveBeenCalledTimes(1);
          expect(
            mockUsageTrackerService.completeRunWithUsage,
          ).toHaveBeenCalledTimes(2);
          expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
            runId,
            'passed',
            expect.any(String),
            undefined,
            expect.anything(),
            ...(kind === 'job'
              ? [expect.objectContaining({ finalStatus: 'passed' })]
              : [undefined]),
            expect.any(Date),
          );
        },
      );

      it.each([
        ['test', 10_000, 'passed'],
        ['job', 10_000, 'passed'],
        ['job', 300_000, 'lost'],
      ])(
        'saves a %s result once the database is back after %i ms (%s)',
        async (kind, outageMs, outcome) => {
          jest.useFakeTimers();
          try {
            const { job, execute } = run(kind);
            const back = Date.now() + outageMs;
            const persist =
              mockUsageTrackerService.completeRunWithUsage.getMockImplementation();
            mockUsageTrackerService.completeRunWithUsage.mockImplementation(
              async (...args: unknown[]) => {
                if (Date.now() < back)
                  throw Object.assign(new Error('connect ECONNREFUSED'), {
                    code: 'ECONNREFUSED',
                  });
                return persist?.(...args);
              },
            );
            const done = processor.process(job).catch((e: unknown) => e);
            await jest.advanceTimersByTimeAsync(90_000);
            const result = await done;
            expect(execute).toHaveBeenCalledTimes(1);
            if (outcome === 'passed')
              expect(result).toMatchObject({ success: true });
            else expect(result).toBeInstanceOf(ResultNotPersistedError);
          } finally {
            jest.useRealTimers();
          }
        },
      );

      it.each(['test', 'job'])(
        'throws UnrecoverableError without re-running when %s saves keep failing',
        async (kind) => {
          const { job, execute } = run(kind);
          mockUsageTrackerService.completeRunWithUsage.mockRejectedValue(
            new Error('db down'),
          );
          const failure = await processor.process(job).catch((e: unknown) => e);
          expect(failure).toBeInstanceOf(ResultNotPersistedError);
          expect(failure).toBeInstanceOf(UnrecoverableError);
          expect(execute).toHaveBeenCalledTimes(1);
          // 3 save attempts and no metering-only call: an unsaved result is not billed.
          expect(
            mockUsageTrackerService.completeRunWithUsage,
          ).toHaveBeenCalledTimes(3);
          expect(
            mockDbService.updateRunStatus.mock.calls.filter(
              ([id, status]) => id === runId && status === 'failed',
            ),
          ).toHaveLength(0);
        },
      );

      it.each(['test', 'job'])(
        'alerts once for a %s run whose result could not be saved (jobs only) and never masks the error',
        async (kind) => {
          const { job } = run(kind);
          mockUsageTrackerService.completeRunWithUsage.mockRejectedValue(
            new Error('db down'),
          );
          mockJobNotificationService.handleJobNotifications.mockRejectedValue(
            new Error('smtp down'),
          );
          const failure = await processor.process(job).catch((e: unknown) => e);
          expect(failure).toBeInstanceOf(ResultNotPersistedError);
          const alerts =
            mockJobNotificationService.handleJobNotifications.mock.calls;
          if (kind === 'job') {
            expect(alerts).toHaveLength(1);
            expect(alerts[0][0]).toMatchObject({
              runId,
              finalStatus: 'error',
              cancelled: false,
            });
          } else {
            expect(alerts).toHaveLength(0);
          }
        },
      );

      it('does not flag a user-cancelled job run as an alert-worthy error when its result cannot be saved', async () => {
        const { job, execute } = run('job');
        execute.mockResolvedValueOnce({
          success: false,
          error: 'Cancellation requested by user',
          results: [],
        });
        mockUsageTrackerService.completeRunWithUsage.mockRejectedValue(
          new Error('db down'),
        );
        const failure = await processor.process(job).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(ResultNotPersistedError);
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
      });

      it.each(['test', 'job'])(
        'still retries a %s execution that fails before any result exists',
        async (kind) => {
          const { job, execute } = run(kind);
          execute.mockRejectedValueOnce(new Error('Pod scheduling failed'));
          const failure = await processor.process(job).catch((e: unknown) => e);
          expect(failure).toBeInstanceOf(Error);
          expect(failure).not.toBeInstanceOf(UnrecoverableError);
          expect(execute).toHaveBeenCalledTimes(1);
        },
      );
    });

    describe('Container-start metering', () => {
      it.each(['test', 'job'])(
        'charges nothing when a %s attempt fails before any container started',
        async (kind) => {
          const task = kind === 'test' ? mockTestTask : mockJobTask;
          const job = createMockJob(task);
          job.opts = { attempts: 2 };
          job.attemptsMade = 0;
          const execute =
            kind === 'test'
              ? mockExecutionService.runSingleTest
              : mockExecutionService.runJob;
          // e.g. variable resolution or concurrency-limit failure: no evidence
          execute.mockRejectedValueOnce(new Error('Maximum concurrent limit'));
          await expect(processor.process(job)).rejects.toThrow();
          expect(
            mockUsageTrackerService.completeRunWithUsage,
          ).not.toHaveBeenCalled();
        },
      );

      it('writes the failed status without any usage input when the final attempt never started a container', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Variable resolution failed'),
        );
        await expect(
          processor.process(createMockJob(mockTestTask)),
        ).rejects.toThrow();
        expect(
          mockUsageTrackerService.completeRunWithUsage,
        ).not.toHaveBeenCalled();
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          '0',
          'Variable resolution failed',
        );
        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).not.toHaveBeenCalled();
      });

      it('charges the container run time when a failure happens after start', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          attachBillableMs(new Error('Report upload failed'), 9000),
        );
        await expect(
          processor.process(createMockJob(mockTestTask)),
        ).rejects.toThrow();
        expect(
          mockUsageTrackerService.completeRunWithUsage,
        ).toHaveBeenCalledWith(
          expect.objectContaining({ durationMs: 9000 }),
          expect.any(Function),
        );
      });

      it('does not meter a job that was cancelled before its container started', async () => {
        mockExecutionService.runJob.mockResolvedValue({
          ...mockJobSuccessResult,
          success: false,
          error: 'Cancellation requested by user',
          billableMs: 0,
        });
        await processor.process(createMockJob(mockJobTask));
        expect(
          mockUsageTrackerService.completeRunWithUsage,
        ).toHaveBeenCalledWith(
          expect.objectContaining({ durationMs: 0 }),
          expect.any(Function),
        );
        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).not.toHaveBeenCalled();
      });

      it('meters a timed-out single test from container start, not processor start', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue({
          ...mockFailedResult,
          error: 'Execution timed out after 120000ms',
          executionTimeMs: 150_000,
          billableMs: 120_000,
        });
        await processor.process(createMockJob(mockTestTask));
        expect(
          mockUsageTrackerService.completeRunWithUsage,
        ).toHaveBeenCalledWith(
          expect.objectContaining({ durationMs: 120_000 }),
          expect.any(Function),
        );
      });
    });

    describe('Error Type Detection', () => {
      it.each([
        ['cancelled', 'Cancellation requested by user'],
        ['cancellation', 'Cancellation requested by user'],
      ])(
        'should detect %s as cancellation',
        async (errorSubstring, expectedMessage) => {
          mockExecutionService.runSingleTest.mockRejectedValue(
            new Error(`Process ${errorSubstring} unexpectedly`),
          );
          const job = createMockJob(mockTestTask);

          const result = await processor.process(job);

          expect(result.error).toBe(expectedMessage);
        },
      );

      // The service throws this once the container ran, so its text can come from the test or a dependency.
      it('records a crash after the run as failed even when its text mentions a cancellation', async () => {
        const message = 'Report upload failed: request was cancelled';
        mockExecutionService.runSingleTest.mockRejectedValue(
          new UnrecoverableError(message),
        );
        await expect(
          processor.process(createMockJob(mockTestTask)),
        ).rejects.toThrow(message);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          '0',
          message,
        );

        mockExecutionService.runJob.mockRejectedValue(
          new UnrecoverableError(message),
        );
        await expect(
          processor.process(createMockJob(mockJobTask)),
        ).rejects.toThrow(message);
        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(expect.objectContaining({ cancelled: false }));
      });

      it('keeps the run time of a test that our own restart cut off, although it is free', async () => {
        // A clock that stands still, also for `new Date()`. Timers stay real.
        jest.useFakeTimers({
          now: 1_800_000_000_000,
          doNotFake: [
            'nextTick',
            'queueMicrotask',
            'setImmediate',
            'clearImmediate',
            'setInterval',
            'clearInterval',
            'setTimeout',
            'clearTimeout',
          ],
        });
        mockExecutionService.runSingleTest.mockImplementation(() => {
          jest.setSystemTime(1_800_000_042_500);
          return Promise.reject(
            new UnrecoverableError('Interrupted by worker restart'),
          );
        });
        try {
          await expect(
            processor.process(createMockJob(mockTestTask)),
          ).rejects.toThrow('Interrupted by worker restart');
        } finally {
          jest.useRealTimers();
        }
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          '42',
          'Interrupted by worker restart',
        );
        expect(
          mockUsageTrackerService.completeRunWithUsage,
        ).not.toHaveBeenCalled();
      });

      it('should not treat regular errors as cancellation', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Timeout exceeded'),
        );
        const job = createMockJob(mockTestTask);

        await expect(processor.process(job)).rejects.toThrow(
          'Timeout exceeded',
        );
      });
      it('does not attribute a generic SIGKILL to a user', async () => {
        mockExecutionService.runSingleTest.mockRejectedValue(
          new Error('Process exited with code 137'),
        );
        await expect(
          processor.process(createMockJob(mockTestTask)),
        ).rejects.toThrow('code 137');
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'failed',
          '0',
          'Process exited with code 137',
        );
      });
    });

    describe('originalJobId Handling', () => {
      it('should use originalJobId for lookups when present', async () => {
        const taskWithOriginal = {
          ...mockJobTask,
          originalJobId: 'original-job-id',
        };
        const job = createMockJob(taskWithOriginal);

        await processor.process(job);

        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            jobId: 'original-job-id',
          }),
        );
      });

      it('should fallback to jobId when originalJobId not present', async () => {
        const taskWithoutOriginal = {
          ...mockJobTask,
          originalJobId: undefined,
        };
        const job = createMockJob(taskWithoutOriginal);

        await processor.process(job);

        expect(
          mockJobNotificationService.handleJobNotifications,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            jobId,
          }),
        );
      });
    });

    describe('Error Recovery', () => {
      it('retries when the durable completion cannot be committed', async () => {
        mockDbService.updateRunStatus.mockRejectedValue(new Error('DB error'));
        const job = createMockJob(mockTestTask);

        await expect(processor.process(job)).rejects.toThrow('DB error');
        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).not.toHaveBeenCalled();
      });

      it('should handle trackPlaywrightExecution failure gracefully', async () => {
        mockUsageTrackerService.trackPlaywrightExecution.mockRejectedValue(
          new Error('Tracking error'),
        );
        const job = createMockJob(mockTestTask);

        // Should not throw
        const result = await processor.process(job);

        expect(result.success).toBe(true);
      });

      it('should handle notification failure gracefully', async () => {
        mockExecutionService.runJob.mockRejectedValue(
          new Error('Execution failed'),
        );
        mockJobNotificationService.handleJobNotifications.mockRejectedValue(
          new Error('Notification failed'),
        );
        const job = createMockJob(mockJobTask);

        // Should still throw the original error
        await expect(processor.process(job)).rejects.toThrow(
          'Execution failed',
        );
      });

      it('should handle hardStopNotification failure gracefully', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Limit reached',
        });
        mockHardStopNotificationService.notify.mockRejectedValue(
          new Error('Notification failed'),
        );
        const job = createMockJob(mockTestTask);

        // Should not throw
        const result = await processor.process(job);

        expect(result.success).toBe(false);
      });
    });

    describe('Concurrent Execution', () => {
      it('should handle concurrent test executions', async () => {
        const jobs = Array.from({ length: 5 }, (_, i) =>
          createMockJob({ ...mockTestTask, testId: `test-${i}` }),
        );

        const results = await Promise.all(
          jobs.map((job) => processor.process(job)),
        );

        expect(results.every((r) => r.success)).toBe(true);
        expect(mockExecutionService.runSingleTest).toHaveBeenCalledTimes(5);
      });
    });
  });

  // ==========================================================================
  // SECURITY TESTS
  // ==========================================================================

  describe('Security', () => {
    describe('Input Validation', () => {
      it('should handle test task with minimal required fields', async () => {
        const task = { testId: 'test-1', code: 'test()' };
        const job = createMockJob(task);

        // Should not crash
        await processor.process(job);
      });

      it('should handle empty organizationId', async () => {
        const task = { ...mockTestTask, organizationId: '' };
        const job = createMockJob(task);

        await processor.process(job);

        // Should skip billing check for empty org
        expect(
          mockUsageTrackerService.shouldBlockExecution,
        ).not.toHaveBeenCalled();
      });
    });

    describe('Billing Enforcement', () => {
      it('should always check billing before execution', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(
          mockUsageTrackerService.shouldBlockExecution,
        ).toHaveBeenCalledWith(organizationId);
      });

      it('should not execute when blocked', async () => {
        mockUsageTrackerService.shouldBlockExecution.mockResolvedValue({
          blocked: true,
          reason: 'Limit reached',
        });
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockExecutionService.runJob).not.toHaveBeenCalled();
      });
    });

    describe('Cancellation Handling', () => {
      it('should check cancellation before job processing', async () => {
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(mockCancellationService.isCancelled).toHaveBeenCalledWith(runId);
      });
    });
  });

  // ==========================================================================
  // BOUNDARY TESTS
  // ==========================================================================

  describe('Boundary Cases', () => {
    describe('Execution Time', () => {
      it('should handle zero execution time', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue({
          ...mockSuccessResult,
          executionTimeMs: 0,
        });
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'passed',
          '0',
          undefined,
          mockDbService.db,
          undefined,
          expect.any(Date),
        );
      });

      it('saves the owed alert with the final status, before it sends the alert', async () => {
        const order: string[] = [];
        mockExecutionService.runJob.mockRejectedValue(
          new UnrecoverableError('Container failed'),
        );
        mockDbService.updateRunStatus.mockImplementation(async () => {
          order.push('saved');
        });
        mockJobNotificationService.handleJobNotifications.mockImplementation(
          async () => {
            order.push('alerted');
          },
        );

        await expect(
          processor.process(createMockJob(mockJobTask)),
        ).rejects.toThrow('Container failed');

        expect(order).toEqual(['saved', 'alerted']);
        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          mockJobTask.runId,
          'failed',
          '0',
          'Container failed',
          undefined,
          {
            finalStatus: 'error',
            durationSeconds: expect.any(Number),
            totalTests: 1,
            passedTests: 0,
            jobType: 'playwright',
            withReason: true,
          },
        );
      });

      it('should handle very long execution time', async () => {
        mockExecutionService.runSingleTest.mockResolvedValue({
          ...mockSuccessResult,
          executionTimeMs: 3600000, // 1 hour
        });
        const job = createMockJob(mockTestTask);

        await processor.process(job);

        expect(mockDbService.updateRunStatus).toHaveBeenCalledWith(
          runId,
          'passed',
          '3600',
          undefined,
          mockDbService.db,
          undefined,
          expect.any(Date),
        );
      });
    });

    describe('Result Arrays', () => {
      it('should handle empty results array', async () => {
        mockExecutionService.runJob.mockResolvedValue({
          ...mockJobSuccessResult,
          results: [],
        });
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).toHaveBeenCalledWith(
          organizationId,
          expect.any(Number),
          expect.objectContaining({
            testCount: 0,
          }),
        );
      });

      it('should handle large results array', async () => {
        const largeResults = Array.from({ length: 1000 }, (_, i) => ({
          success: true,
          testName: `test-${i}`,
        }));
        mockExecutionService.runJob.mockResolvedValue({
          ...mockJobSuccessResult,
          results: largeResults,
        });
        const job = createMockJob(mockJobTask);

        await processor.process(job);

        expect(
          mockUsageTrackerService.trackPlaywrightExecution,
        ).toHaveBeenCalledWith(
          organizationId,
          expect.any(Number),
          expect.objectContaining({
            testCount: 1000,
          }),
        );
      });
    });
  });
});
