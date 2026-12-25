/**
 * Runs ended by a worker restart: never a user cancellation, never re-run once the container
 * started, and delayed (not consumed) when it never started.
 */
import type { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import {
  CLUSTER_UNAVAILABLE_ERROR,
  EXECUTION_QUOTA_ERROR,
  WORKER_INTERRUPTED_ERROR,
} from '../../common/security/container-executor.service';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';
import { getBillableMs } from '../../common/billable-ms';
import { ExecutionService } from './execution.service';
import { ExecutionCapacityError } from './execution-admission.service';

function createService() {
  const dbService = {
    storeReportMetadata: jest.fn().mockResolvedValue(undefined),
    mergeRunMetadata: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ExecutionService(
    { get: () => undefined } as unknown as ConfigService,
    {
      getBaseUrlForEntity: () => 'https://s3/run',
      prepareFileVariables: jest
        .fn()
        .mockResolvedValue({ additionalFiles: {}, filePaths: {} }),
    } as never,
    dbService as never,
    {} as never,
    { uploadReport: jest.fn() } as never,
    {} as never,
    { isCancelled: jest.fn().mockResolvedValue(false) } as never,
    {} as never,
    {
      resolveProjectVariables: jest
        .fn()
        .mockResolvedValue({ variables: {}, secrets: {}, files: {} }),
    } as never,
    {} as never,
  );
  return { service, dbService };
}

const singleTask = {
  testId: 'test-1',
  code: 'test("a", async () => {});',
  runId: 'run-1',
  organizationId: 'org-1',
  projectId: 'project-1',
};
const jobTask = {
  jobId: 'job-1',
  runId: 'run-1',
  organizationId: 'org-1',
  projectId: 'project-1',
  testScripts: [{ id: 'test-1', script: 'test("a", async () => {});' }],
};

describe.each([
  ['single test', 'runSingleTestReserved', singleTask],
  ['job', 'runJobReserved', jobTask],
] as const)('ExecutionService interrupted %s', (_label, method, task) => {
  let service: ExecutionService;
  let dbService: ReturnType<typeof createService>['dbService'];

  beforeEach(() => {
    ({ service, dbService } = createService());
  });
  afterEach(() => service.onModuleDestroy());

  const run = () =>
    (
      service as unknown as Record<
        string,
        (task: unknown) => Promise<Record<string, unknown>>
      >
    )[method](task);

  it('delays the run without recording anything when the pod never started', async () => {
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: false,
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
        stdout: '',
        stderr: '',
        billableMs: 0,
      } as never);

    await expect(run()).rejects.toBeInstanceOf(ExecutionCapacityError);

    expect(dbService.storeReportMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
    expect(dbService.storeReportMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('delays a run the full execution quota kept from starting, without recording a failure', async () => {
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: false,
        capacityExhausted: true,
        started: false,
        error: EXECUTION_QUOTA_ERROR,
        stdout: '',
        stderr: EXECUTION_QUOTA_ERROR,
        billableMs: 0,
      } as never);

    await expect(run()).rejects.toBeInstanceOf(ExecutionCapacityError);
    expect(dbService.storeReportMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('delays a run the Kubernetes API kept from starting, without recording a failure', async () => {
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: false,
        clusterUnavailable: true,
        started: false,
        error: CLUSTER_UNAVAILABLE_ERROR,
        stdout: '',
        stderr: CLUSTER_UNAVAILABLE_ERROR,
        billableMs: 0,
      } as never);

    const failure = run();
    await expect(failure).rejects.toBeInstanceOf(ExecutionCapacityError);
    await expect(failure).rejects.toThrow(CLUSTER_UNAVAILABLE_ERROR);
    expect(dbService.storeReportMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('ends a started run as an interrupted failure, not a cancellation', async () => {
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: false,
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
        stdout: '',
        stderr: '',
        billableMs: 42_000,
      } as never);

    const outcome = await run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );

    expect(dbService.storeReportMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
    if ('error' in outcome) {
      // A single test throws so the processor records it; BullMQ must not re-run it.
      expect(outcome.error).toBeInstanceOf(UnrecoverableError);
      expect((outcome.error as Error).message).toBe(WORKER_INTERRUPTED_ERROR);
      expect(getBillableMs(outcome.error)).toBe(42_000);
    } else {
      expect(outcome.value).toMatchObject({
        success: false,
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
        billableMs: 42_000,
      });
      expect(outcome.value.error).not.toBe(RUN_CANCELLATION_MARKER);
    }
  });

  it('still records an explicit cancellation as a cancellation', async () => {
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: false,
        cancelled: true,
        error: 'Execution cancelled (exit code 137)',
        stdout: '',
        stderr: '',
        billableMs: 5_000,
      } as never);

    const outcome = await run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );

    expect(dbService.storeReportMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'error' }),
    );
    if ('error' in outcome) {
      // A user cancellation after the container ran is not wrapped: the processor handles it.
      expect(outcome.error).not.toBeInstanceOf(UnrecoverableError);
    } else {
      expect(outcome.value.error).toBe(RUN_CANCELLATION_MARKER);
    }
  });
});

it.each([
  ['a check', true, undefined, /^monitor:/],
  ['a test without a run', false, undefined, /^test:/],
  ['a test of a run', false, 'run-1', /^run-1$/],
])('reserves the time of %s under its own id', async (_n, check, runId, id) => {
  const { service } = createService();
  const admission = { run: jest.fn().mockResolvedValue({}) };
  Object.assign(service, { admissionService: admission });
  await service.runSingleTest({ ...singleTask, runId }, true, check);
  expect(admission.run).toHaveBeenCalledWith(
    'org-1',
    expect.stringMatching(id),
    'playwright',
    expect.any(Number),
    expect.any(Function),
  );
  service.onModuleDestroy();
});

describe('ExecutionService post-container failures of a single test', () => {
  it.each([
    ['plain failure', 'result could not be saved'],
    // A message that merely mentions cancellation must not bypass the no-rerun rule.
    ['message mentioning cancelled', 'upload cancelled by proxy'],
  ])(
    'throws UnrecoverableError after the container ran: %s',
    async (_n, message) => {
      const { service, dbService } = createService();
      jest
        .spyOn(service, '_executePlaywrightNativeRunner' as never)
        .mockResolvedValue({
          success: true,
          stdout: '',
          stderr: '',
          billableMs: 9_000,
        } as never);
      jest
        .spyOn(service, 'evaluatePlaywrightReport' as never)
        .mockRejectedValue(new Error(message) as never);

      const error = await service['runSingleTestReserved'](singleTask).catch(
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toBe(message);
      expect(getBillableMs(error)).toBe(9_000);
      expect(dbService.storeReportMetadata).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'failed' }),
      );
      service.onModuleDestroy();
    },
  );

  it('logs the failure text only on [run-output] lines', async () => {
    const { service } = createService();
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: true,
        stdout: '',
        stderr: '',
        billableMs: 9_000,
      } as never);
    jest
      .spyOn(service, 'evaluatePlaywrightReport' as never)
      .mockRejectedValue(new Error('Received: Welcome John Smith') as never);

    await service['runSingleTestReserved'](singleTask).catch(() => undefined);

    const lines = errorSpy.mock.calls.map(([m]) => String(m));
    expect(lines).toContainEqual(
      expect.stringMatching(
        /Unhandled error during single test execution \(Error\)$/,
      ),
    );
    const quoting = lines.filter((l) => l.includes('John Smith'));
    expect(quoting.length).toBeGreaterThan(0);
    for (const line of quoting)
      expect(line.startsWith('[run-output]')).toBe(true);
    errorSpy.mockRestore();
    service.onModuleDestroy();
  });

  it('treats a sub-second container (started, zero billable time) as run', async () => {
    const { service } = createService();
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: true,
        started: true,
        stdout: '',
        stderr: '',
        billableMs: 0,
      } as never);
    jest
      .spyOn(service, 'evaluatePlaywrightReport' as never)
      .mockRejectedValue(new Error('report missing') as never);

    const error = await service['runSingleTestReserved'](singleTask).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(UnrecoverableError);
    service.onModuleDestroy();
  });

  it('keeps a plain retryable error when no container started', async () => {
    const { service } = createService();
    jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockResolvedValue({
        success: false,
        error: 'Kubernetes unavailable',
        stdout: '',
        stderr: '',
        billableMs: 0,
      } as never);
    jest
      .spyOn(service, 'evaluatePlaywrightReport' as never)
      .mockRejectedValue(new Error('report missing') as never);

    const error = await service['runSingleTestReserved'](singleTask).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    service.onModuleDestroy();
  });
});

describe('ExecutionService.executePlaywrightDirectly interrupted result', () => {
  it('keeps the interrupted flag and message, whatever the secret redaction does to the text', async () => {
    const { service } = createService();
    Object.assign(service, {
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => '/browsers',
      },
    });
    jest.spyOn(service, 'executeCommandSafely' as never).mockResolvedValue({
      success: false,
      interrupted: true,
      error: WORKER_INTERRUPTED_ERROR,
      stdout: '',
      stderr: 'some unrelated stderr',
    } as never);

    const result = await service['executePlaywrightDirectly'](
      { scriptContent: 'test', fileName: 'test.spec.ts' },
      '/tmp/reports',
      false,
    );

    expect(result.interrupted).toBe(true);
    expect(result.error).toBe(WORKER_INTERRUPTED_ERROR);
    service.onModuleDestroy();
  });
});

describe('ExecutionService.executePlaywrightDirectly quota result', () => {
  it('passes the capacity flag from the container through to the run', async () => {
    const { service } = createService();
    Object.assign(service, {
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => '/browsers',
      },
    });
    jest.spyOn(service, 'executeCommandSafely' as never).mockResolvedValue({
      success: false,
      capacityExhausted: true,
      started: false,
      error: EXECUTION_QUOTA_ERROR,
      stdout: '',
      stderr: EXECUTION_QUOTA_ERROR,
    } as never);

    const result = await service['executePlaywrightDirectly'](
      { scriptContent: 'test', fileName: 'test.spec.ts' },
      '/tmp/reports',
      false,
    );

    expect(result.capacityExhausted).toBe(true);
    expect(result.error).toBe(EXECUTION_QUOTA_ERROR);
    service.onModuleDestroy();
  });

  it('passes a runner fault and its reason from the container to the single test result', async () => {
    const { service } = createService();
    Object.assign(service, {
      reportUploadService: {
        uploadReport: async () => ({ success: false, error: 'no report' }),
      },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => '/browsers',
        executeInContainer: async () => ({
          success: false,
          exitCode: 78,
          stdout: '',
          stderr: '',
          duration: 5,
          billableMs: 0,
          timedOut: false,
          started: false,
          runnerFault: 'cluster',
          error: 'network isolation not enforced',
        }),
      },
    });
    const result = await (
      service as unknown as {
        runSingleTestReserved: (task: unknown) => Promise<object>;
      }
    ).runSingleTestReserved(singleTask);
    expect(result).toMatchObject({
      success: false,
      runnerFault: 'cluster',
      error: 'network isolation not enforced',
    });
    service.onModuleDestroy();
  });

  describe('the time a run is charged for, on a trial and on a paid plan', () => {
    const fault = {
      success: false,
      exitCode: 1,
      stdout: '',
      stderr: '',
      duration: 30_000,
      billableMs: 30_000,
      timedOut: false,
      started: true,
    };
    const outage = { ...fault, runnerFault: 'cluster', clusterOutage: true };
    const restart = {
      ...fault,
      interrupted: true,
      error: WORKER_INTERRUPTED_ERROR,
    };

    it.each<[string, object, boolean, number]>([
      ['a check that an outage cut off', outage, true, 0],
      ['a check that a worker restart cut off', restart, true, 0],
      [
        'a check whose script may have caused the fault',
        { ...fault, runnerFault: 'cluster' },
        true,
        30_000,
      ],
      ['a check that failed', fault, true, 30_000],
      ['a test run that an outage cut off', outage, false, 30_000],
      ['a test run that a restart cut off', restart, false, 30_000],
    ])('%s', async (_name, container, isMonitor, charged) => {
      const { service } = createService();
      const executeInContainer = jest.fn().mockResolvedValue(container);
      Object.assign(service, {
        reportUploadService: {
          uploadReport: async () => ({ success: false, error: 'no report' }),
        },
        containerExecutorService: {
          resolveWorkerDir: async () => '/worker',
          resolveBrowsersPath: async () => '/browsers',
          executeInContainer,
        },
      });
      const run = (
        service as unknown as {
          runSingleTestReserved: (
            task: unknown,
            bypassConcurrencyCheck: boolean,
            isMonitor: boolean,
          ) => Promise<{ billableMs?: number }>;
        }
      ).runSingleTestReserved(singleTask, isMonitor, isMonitor);
      // The trial allowance and paid usage both take the time from here, or from the error.
      const ms = await run
        .then(
          (result) => result.billableMs,
          (error: unknown) => {
            // It ran in part, so it must not run again.
            expect(error).toBeInstanceOf(UnrecoverableError);
            return getBillableMs(error);
          },
        )
        .finally(() => service.onModuleDestroy());
      expect(ms).toBe(charged);
      // Only a check needs the extra read of the pod.
      expect(executeInContainer).toHaveBeenCalledWith(
        null,
        expect.anything(),
        expect.objectContaining({ checkForOutage: isMonitor }),
      );
    });
  });

  it('passes the cluster-unavailable flag from the container through to the run', async () => {
    const { service } = createService();
    Object.assign(service, {
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => '/browsers',
        // Stub the executor itself so the real executeCommandSafely mapping is exercised.
        executeInContainer: async () => ({
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: CLUSTER_UNAVAILABLE_ERROR,
          duration: 5,
          billableMs: 0,
          timedOut: false,
          started: false,
          clusterUnavailable: true,
          error: CLUSTER_UNAVAILABLE_ERROR,
        }),
      },
    });

    const result = await service['executePlaywrightDirectly'](
      { scriptContent: 'test', fileName: 'test.spec.ts' },
      '/tmp/reports',
      false,
    );

    expect(result.clusterUnavailable).toBe(true);
    service.onModuleDestroy();
  });
});
