jest.mock('fs/promises');

import * as fsPromises from 'fs/promises';
import { mkdtempSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  computeBillableMs,
  ContainerExecutionOptions,
  ContainerExecutorService,
} from './container-executor.service';
import { CancellationService } from '../services/cancellation.service';
import { EventEmitter } from 'events';
import { join } from 'path';
import { PassThrough, Writable } from 'stream';
import { registerIntakeStopper, trackInFlight } from '../shutdown-intake';
import {
  CLUSTER_LOST_ERROR,
  isClusterUnavailable,
  EXECUTION_QUOTA_ERROR,
  CLUSTER_UNAVAILABLE_ERROR,
  EXECUTION_OUTPUT_TOO_LARGE_ERROR,
  EXECUTION_QUOTA_UNCONFIRMED_ERROR,
  ExecutionOutputError,
  WORKER_INTERRUPTED_ERROR,
} from './container-executor.service';

const defaultOptions: ContainerExecutionOptions = {
  inlineScriptContent: 'console.log("hello")',
  inlineScriptFileName: 'test.spec.ts',
  timeoutMs: 30000,
  memoryLimitMb: 512,
  cpuLimit: 0.5,
};

describe('ContainerExecutorService', () => {
  let service: ContainerExecutorService;
  let mockConfigGet: jest.Mock;

  beforeEach(async () => {
    jest.clearAllMocks();

    mockConfigGet = jest.fn((key: string, defaultValue?: string) => {
      const config: Record<string, string> = {
        WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
      };
      return config[key] ?? defaultValue;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ContainerExecutorService,
        {
          provide: ConfigService,
          useValue: {
            get: mockConfigGet,
          },
        },
        {
          provide: CancellationService,
          useValue: {
            isCancelled: jest.fn().mockResolvedValue(false),
            clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<ContainerExecutorService>(ContainerExecutorService);
    jest
      .spyOn(service as any, 'ensureKubernetesClients')
      .mockResolvedValue(undefined);
    await service.onModuleInit();
  });

  afterEach(async () => {
    await service.onModuleDestroy();
  });

  describe('shutdown', () => {
    it('waits for in-flight runs to finish before deleting remaining jobs', async () => {
      jest.useFakeTimers();
      try {
        const deleteJob = jest
          .spyOn(service as any, 'deleteExecutionJob')
          .mockResolvedValue(undefined);
        (service as any).runningJobs.set('run-1', 'job-1');
        const destroyed = service.onModuleDestroy();
        await jest.advanceTimersByTimeAsync(5000);
        expect(deleteJob).not.toHaveBeenCalled();

        (service as any).runningJobs.delete('run-1');
        await jest.advanceTimersByTimeAsync(1000);
        await destroyed;
        expect(deleteJob).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      ['600000000', 3_901_000, 3_900_000],
      ['abc', 21_000, 20_000],
      ['-5', 21_000, 20_000],
      ['', 21_000, 20_000],
      ['   ', 21_000, 20_000],
    ])(
      'WORKER_SHUTDOWN_DRAIN_MS=%s drains for the expected bound',
      async (value, advanceMs, boundMs) => {
        jest.useFakeTimers();
        process.env.WORKER_SHUTDOWN_DRAIN_MS = value;
        try {
          const deleteJob = jest
            .spyOn(service as any, 'deleteExecutionJob')
            .mockResolvedValue(undefined);
          (service as any).runningJobs.set('run-3', 'job-3');
          const destroyed = service.onModuleDestroy();
          await jest.advanceTimersByTimeAsync(boundMs - 2000);
          expect(deleteJob).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(advanceMs - boundMs + 2000);
          await destroyed;
          expect(deleteJob).toHaveBeenCalledWith('job-3');
        } finally {
          delete process.env.WORKER_SHUTDOWN_DRAIN_MS;
          jest.useRealTimers();
        }
      },
    );

    it('stops queue intake before the drain wait begins', async () => {
      jest.useFakeTimers();
      const events: string[] = [];
      const unregister = registerIntakeStopper(() => {
        events.push('intake-stopped');
      });
      try {
        const deleteJob = jest
          .spyOn(service as any, 'deleteExecutionJob')
          .mockResolvedValue(undefined);
        (service as any).runningJobs.set('run-4', 'job-4');
        const destroyed = service.onModuleDestroy();
        await jest.advanceTimersByTimeAsync(0);
        expect(events).toEqual(['intake-stopped']);
        expect(deleteJob).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(21_000);
        await destroyed;
      } finally {
        unregister();
        jest.useRealTimers();
      }
    });

    it('keeps draining while work is in flight before it reaches a container, then refuses new Jobs', async () => {
      jest.useFakeTimers();
      try {
        const createJob = jest.fn();
        service['batchApi'] = {
          createNamespacedJob: createJob,
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        let release!: () => void;
        const inFlight = trackInFlight(
          () => new Promise<void>((resolve) => (release = resolve)),
        );
        let drained = false;
        const destroyed = service.onModuleDestroy().then(() => {
          drained = true;
        });

        await jest.advanceTimersByTimeAsync(10_000);
        expect(drained).toBe(false);

        release();
        await inFlight;
        await jest.advanceTimersByTimeAsync(1000);
        await destroyed;
        expect(drained).toBe(true);

        const result = await service.executeInContainer(
          null,
          ['node'],
          defaultOptions,
        );
        expect(result).toMatchObject({
          success: false,
          interrupted: true,
          billableMs: 0,
          error: WORKER_INTERRUPTED_ERROR,
        });
        expect(createJob).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('deletes a Job that was being created when the drain ended and reports it interrupted', async () => {
      service['batchApi'] = {
        createNamespacedJob: jest.fn().mockImplementation(async () => {
          service['shuttingDown'] = true;
          return { metadata: { uid: 'job-uid' } };
        }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['createExecutionSecret'] = jest.fn().mockResolvedValue(undefined);
      service['waitForExecutionPod'] = jest.fn();
      const deleteJob = jest.fn().mockResolvedValue(undefined);
      service['deleteExecutionJob'] = deleteJob;
      // Reaching the check means the shutdown flag flipped after the entry guard.
      const result = await service['executeInKubernetes'](
        ['node'],
        { ...defaultOptions, runId: 'run-5' },
        {
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        } as never,
      );
      expect(result).toMatchObject({
        success: false,
        interrupted: true,
        billableMs: 0,
        started: false,
        error: WORKER_INTERRUPTED_ERROR,
      });
      expect(service['waitForExecutionPod']).not.toHaveBeenCalled();
      expect(deleteJob).toHaveBeenCalledTimes(1);
      expect(service['runningJobs'].has('run-5')).toBe(false);
    });

    it('reports interrupted at once when shutdown deleted the Job before its pod was listed', async () => {
      service['shutdownDeletedRunIds'].add('run-6');
      service['coreApi'] = {
        listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      await expect(
        service['waitForExecutionPod']('job-6', 'run-6'),
      ).rejects.toThrow(WORKER_INTERRUPTED_ERROR);
      expect(service['coreApi'].listNamespacedPod).not.toHaveBeenCalled();
    });

    describe('pod admission rejection', () => {
      const withEvents = (
        listNamespacedEvent: jest.Mock,
        pods: unknown[] = [],
      ) => {
        service['coreApi'] = {
          listNamespacedPod: jest
            .fn()
            .mockResolvedValueOnce({ items: pods })
            .mockResolvedValue({ items: [{ metadata: { name: 'pod-a' } }] }),
          listNamespacedEvent,
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
      };

      it('fails at once with a sanitized infrastructure error when admission denied the pod', async () => {
        const listNamespacedEvent = jest.fn().mockResolvedValue({
          items: [
            {
              message:
                'Error creating: pods "j" is forbidden: ValidatingAdmissionPolicy \'p\' denied request\u0007',
            },
          ],
        });
        withEvents(listNamespacedEvent);
        await expect(service['waitForExecutionPod']('job-a')).rejects.toThrow(
          /^Infrastructure error: Execution pod was rejected by the cluster: .*denied request $/,
        );
        expect(listNamespacedEvent).toHaveBeenCalledWith({
          namespace: expect.any(String),
          fieldSelector: 'involvedObject.name=job-a,reason=FailedCreate',
        });
      });

      it('keeps waiting on quota events and on unrelated events', async () => {
        withEvents(
          jest.fn().mockResolvedValue({
            items: [{ message: 'pods "j" is forbidden: exceeded quota: q' }],
          }),
        );
        await expect(service['waitForExecutionPod']('job-b')).resolves.toBe(
          'pod-a',
        );
      });

      it('stops waiting for a pod as soon as the run is cancelled', async () => {
        service['coreApi'] = {
          listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
          listNamespacedEvent: jest.fn().mockResolvedValue({ items: [] }),
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        let cancelled = false;
        const sleep = jest.fn().mockImplementation(async () => {
          cancelled = true;
        });
        service['sleep'] = sleep;
        await expect(
          service['waitForExecutionPod']('job-c2', 'run-c2', () => cancelled),
        ).rejects.toThrow(/cancelled/);
        expect(sleep).toHaveBeenCalledTimes(1);
      });

      it('ends the pod wait as quota exhaustion when quota kept the pod from being created', async () => {
        let now = 0;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          service['coreApi'] = {
            listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
            listNamespacedEvent: jest.fn().mockResolvedValue({
              items: [{ message: 'pods "j" is forbidden: exceeded quota: q' }],
            }),
          } as unknown as NonNullable<(typeof service)['coreApi']>;
          service['sleep'] = jest.fn().mockImplementation(async () => {
            now += 10_000;
          });
          const error = await service['waitForExecutionPod']('job-q').then(
            () => null,
            (e: unknown) => e,
          );
          expect(error).toBeInstanceOf(Error);
          expect(String((error as Error).message)).toMatch(
            /held back by the execution quota/,
          );
        } finally {
          clock.mockRestore();
        }
      });

      it('does not let a stalled events call block pod polling', async () => {
        jest.useFakeTimers();
        try {
          const warn = jest.spyOn(service['logger'], 'warn');
          withEvents(jest.fn().mockReturnValue(new Promise(() => undefined)));
          const pending = service['failIfPodRejected']('job-d');
          await jest.advanceTimersByTimeAsync(5_000);
          await expect(pending).resolves.toBe(false);
          expect(warn).toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      it('tolerates 403 on events and logs once', async () => {
        const warn = jest.spyOn(service['logger'], 'warn');
        withEvents(jest.fn().mockRejectedValue(new Error('HTTP-Code: 403')));
        service['coreApi']!.listNamespacedPod = jest
          .fn()
          .mockResolvedValueOnce({ items: [] })
          .mockResolvedValueOnce({ items: [] })
          .mockResolvedValue({ items: [{ metadata: { name: 'pod-a' } }] });
        await expect(service['waitForExecutionPod']('job-c')).resolves.toBe(
          'pod-a',
        );
        await service['failIfPodRejected']('job-c');
        expect(
          warn.mock.calls.filter((c) =>
            /Cannot read execution events/.test(String(c[0])),
          ),
        ).toHaveLength(1);
      });
    });

    describe('execution quota', () => {
      // Shaped like @kubernetes/client-node's ApiException (code, body, message).
      class ApiException extends Error {
        constructor(
          readonly code: number,
          message: string,
          readonly body: unknown,
          readonly headers: Record<string, string>,
        ) {
          super(message);
        }
      }
      const quotaRejection = () =>
        new ApiException(
          403,
          'HTTP-Code: 403\nMessage: Unknown API Status Code!\nBody: "jobs.batch \\"sc-exec\\" is forbidden: exceeded quota: execution-limits, requested: count/jobs.batch=1"',
          'jobs.batch "sc-exec" is forbidden: exceeded quota: execution-limits',
          {},
        );

      it('reports a Job rejected by the quota as unstarted capacity exhaustion, without the raw cluster text', async () => {
        service['batchApi'] = {
          createNamespacedJob: jest.fn().mockRejectedValue(quotaRejection()),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        const result = await service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          runId: 'run-q1',
        });
        expect(result).toMatchObject({
          success: false,
          capacityExhausted: true,
          started: false,
          billableMs: 0,
          error: EXECUTION_QUOTA_ERROR,
          stderr: EXECUTION_QUOTA_ERROR,
        });
        expect(JSON.stringify(result)).not.toMatch(/exceeded quota|403/);
      });

      it.each([
        [
          'refused',
          Object.assign(
            new Error(
              'request to https://10.43.0.1/apis/batch/v1/namespaces/x/jobs failed, reason: connect ECONNREFUSED 10.43.0.1:443',
            ),
            { code: 'ECONNREFUSED' },
          ),
        ],
        [
          'unauthorized',
          new ApiException(
            401,
            'HTTP-Code: 401\nMessage: Unauthorized',
            '',
            {},
          ),
        ],
        ['server error', new ApiException(503, 'HTTP-Code: 503', '', {})],
        [
          'unreachable behind a fetch-failed cause',
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ETIMEDOUT'), {
              code: 'ETIMEDOUT',
            }),
          }),
        ],
      ])(
        'reports a Kubernetes API that is %s before the Job exists as an unstarted cluster fault',
        async (_label, failure) => {
          service['batchApi'] = {
            createNamespacedJob: jest.fn().mockRejectedValue(failure),
          } as unknown as NonNullable<(typeof service)['batchApi']>;
          service['deleteExecutionJob'] = jest
            .fn()
            .mockResolvedValue(undefined);
          const result = await service.executeInContainer(null, ['node'], {
            ...defaultOptions,
            runId: 'run-c1',
          });
          expect(result).toMatchObject({
            success: false,
            clusterUnavailable: true,
            started: false,
            billableMs: 0,
            error: CLUSTER_UNAVAILABLE_ERROR,
          });
        },
      );

      it('keeps an RBAC 403 or a bad request as a run failure, not a cluster fault', async () => {
        for (const failure of [
          new ApiException(
            403,
            'HTTP-Code: 403\nMessage: forbidden',
            'jobs.batch is forbidden: User cannot create',
            {},
          ),
          new ApiException(422, 'HTTP-Code: 422', 'invalid', {}),
        ]) {
          service['batchApi'] = {
            createNamespacedJob: jest.fn().mockRejectedValue(failure),
          } as unknown as NonNullable<(typeof service)['batchApi']>;
          service['deleteExecutionJob'] = jest
            .fn()
            .mockResolvedValue(undefined);
          const result = await service.executeInContainer(null, ['node'], {
            ...defaultOptions,
            runId: 'run-c2',
          });
          expect(result.clusterUnavailable).toBeUndefined();
          expect(result.success).toBe(false);
        }
      });

      it('does not re-queue when the quota-held Job cannot be deleted', async () => {
        service['batchApi'] = {
          deleteNamespacedJob: jest
            .fn()
            .mockRejectedValue(new Error('timeout')),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        await expect(
          service['confirmNoExecutionPod']('job-q', true),
        ).resolves.toBe(false);
        await expect(
          service['confirmNoExecutionPod']('job-q', false),
        ).resolves.toBe(true);
      });

      it('treats an already deleted Job as gone and re-checks pods before re-queueing', async () => {
        service['batchApi'] = {
          deleteNamespacedJob: jest
            .fn()
            .mockRejectedValue(new ApiException(404, 'NotFound', '', {})),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        const listNamespacedPod = jest
          .fn()
          .mockResolvedValueOnce({ items: [] })
          .mockResolvedValueOnce({ items: [] })
          .mockResolvedValueOnce({ items: [{ metadata: { name: 'late' } }] });
        service['coreApi'] = {
          listNamespacedPod,
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
        // The pod that landed after the delete keeps the run from being re-queued.
        await expect(
          service['confirmNoExecutionPod']('job-q', true),
        ).resolves.toBe(false);
        expect(listNamespacedPod).toHaveBeenCalledTimes(3);
      });

      it('lists pods before deleting the Job, so a pod that started and is then removed is not missed', async () => {
        const calls: string[] = [];
        service['batchApi'] = {
          deleteNamespacedJob: jest.fn().mockImplementation(async () => {
            calls.push('delete');
          }),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['coreApi'] = {
          listNamespacedPod: jest.fn().mockImplementation(async () => {
            calls.push('list');
            // The pod exists until the delete removes it.
            return {
              items: calls.includes('delete')
                ? []
                : [{ metadata: { name: 'started' } }],
            };
          }),
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
        await expect(
          service['confirmNoExecutionPod']('job-q', true),
        ).resolves.toBe(false);
        expect(calls[0]).toBe('list');
      });

      it('does not re-queue when the Job created a pod that was removed before any listing saw it', async () => {
        service['batchApi'] = {
          deleteNamespacedJob: jest.fn().mockResolvedValue({}),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        const listNamespacedEvent = jest.fn().mockResolvedValue({
          items: [{ reason: 'SuccessfulCreate', message: 'Created pod: p' }],
        });
        service['coreApi'] = {
          listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
          listNamespacedEvent,
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
        await expect(
          service['confirmNoExecutionPod']('job-q', true),
        ).resolves.toBe(false);
        expect(listNamespacedEvent).toHaveBeenCalledWith({
          namespace: expect.any(String),
          fieldSelector: 'involvedObject.name=job-q,reason=SuccessfulCreate',
        });
      });

      it('reports a run cancelled while the quota held its pod as cancelled, not re-queued', async () => {
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['createExecutionSecret'] = jest
          .fn()
          .mockResolvedValue(undefined);
        let onCancel: () => void = () => undefined;
        service['startKubernetesCancellationPoller'] = jest
          .fn()
          .mockImplementation((_runId, _job, cb: () => void) => {
            onCancel = cb;
            return setInterval(() => undefined, 60_000);
          });
        service['waitForExecutionPod'] = jest
          .fn()
          .mockImplementation(async () => {
            onCancel();
            throw Object.assign(new Error('quota'), {
              code: 403,
              body: 'exceeded quota: execution-limits',
            });
          });
        const confirm = jest.fn();
        service['confirmNoExecutionPod'] = confirm;
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        const result = await service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          runId: 'run-q4',
        });
        expect(result).toMatchObject({ cancelled: true, exitCode: 137 });
        expect(result.capacityExhausted).toBeUndefined();
        expect(confirm).not.toHaveBeenCalled();
      });

      it('reports a run cancelled after its pod appeared as cancelled when a post-run step throws', async () => {
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['createExecutionSecret'] = jest
          .fn()
          .mockResolvedValue(undefined);
        let onCancel: () => void = () => undefined;
        service['startKubernetesCancellationPoller'] = jest
          .fn()
          .mockImplementation((_runId, _job, cb: () => void) => {
            onCancel = cb;
            return setInterval(() => undefined, 60_000);
          });
        service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
        service['startLogStreamWithReconnect'] = jest
          .fn()
          .mockReturnValue(new AbortController());
        service['waitForExecutionOutcome'] = jest
          .fn()
          .mockImplementation(async () => {
            onCancel();
            throw new Error('artifact extraction failed: pod gone');
          });
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        const result = await service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          runId: 'run-c5',
        });
        expect(result).toMatchObject({
          success: false,
          cancelled: true,
          exitCode: 137,
          error: 'Execution cancelled (exit code 137)',
        });
      });

      it('keeps a non-quota 403 (RBAC) as an ordinary failure', async () => {
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockRejectedValue(
              new ApiException(
                403,
                'HTTP-Code: 403 forbidden: User cannot create jobs',
                'forbidden',
                {},
              ),
            ),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        const result = await service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          runId: 'run-q2',
        });
        expect(result.capacityExhausted).toBeUndefined();
        expect(result.error).toMatch(/User cannot create jobs/);
      });

      it.each([
        ['no pod exists after the Job is deleted', [], true],
        ['a pod exists', [{ metadata: { name: 'pod-q' } }], false],
      ])(
        'after the Secrets exist, re-queues a quota-held run only when %s',
        async (_label, pods, requeued) => {
          const deleteNamespacedJob = jest.fn().mockResolvedValue({});
          service['batchApi'] = {
            createNamespacedJob: jest
              .fn()
              .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
            deleteNamespacedJob,
          } as unknown as NonNullable<(typeof service)['batchApi']>;
          // Two empty pod polls while quota events repeat, then the listing after the Job delete.
          service['coreApi'] = {
            listNamespacedPod: jest
              .fn()
              .mockResolvedValueOnce({ items: [] })
              .mockResolvedValueOnce({ items: [] })
              .mockResolvedValue({ items: pods }),
            // Quota FailedCreate events only: the Job never created a pod.
            listNamespacedEvent: jest
              .fn()
              .mockImplementation(async ({ fieldSelector }) => ({
                items: String(fieldSelector).includes('SuccessfulCreate')
                  ? []
                  : [{ message: 'exceeded quota: execution-limits' }],
              })),
          } as unknown as NonNullable<(typeof service)['coreApi']>;
          service['createExecutionSecret'] = jest
            .fn()
            .mockResolvedValue(undefined);
          let now = 10_000;
          service['sleep'] = jest.fn().mockImplementation(async () => {
            now += 60_000;
          });
          service['deleteExecutionJob'] = jest
            .fn()
            .mockResolvedValue(undefined);
          const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
          let result;
          try {
            result = await service.executeInContainer(null, ['node'], {
              ...defaultOptions,
              runId: 'run-q3',
            });
          } finally {
            clock.mockRestore();
          }
          // A pod already listed keeps the Job for normal cleanup; only an empty Job is deleted first.
          expect(deleteNamespacedJob).toHaveBeenCalledTimes(requeued ? 1 : 0);
          expect(result.error).toBe(
            requeued
              ? EXECUTION_QUOTA_ERROR
              : EXECUTION_QUOTA_UNCONFIRMED_ERROR,
          );
          expect(result.capacityExhausted).toBe(requeued ? true : undefined);
          expect(result.started).toBe(!requeued);
        },
      );
    });

    it('maps any failure after shutdown deleted the run Job to an interrupted result', async () => {
      service['batchApi'] = {
        createNamespacedJob: jest
          .fn()
          .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['createExecutionSecret'] = jest.fn().mockResolvedValue(undefined);
      service['waitForExecutionPod'] = jest
        .fn()
        .mockImplementation(async () => {
          service['shutdownDeletedRunIds'].add('run-7');
          throw new Error('Execution pod for job did not appear within 120s');
        });
      service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        runId: 'run-7',
      });
      // The Secrets existed, so an unobserved start cannot be ruled out: it is not reported unstarted.
      expect(result).toMatchObject({
        success: false,
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
        billableMs: 0,
        started: true,
      });
    });

    it('keeps the interrupted outcome when shutdown deletes the Job during artifact extraction', async () => {
      service['batchApi'] = {
        createNamespacedJob: jest
          .fn()
          .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['createExecutionSecret'] = jest.fn().mockResolvedValue(undefined);
      service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
      service['startLogStreamWithReconnect'] = jest
        .fn()
        .mockReturnValue(new AbortController());
      service['extractPodArtifacts'] = jest
        .fn()
        .mockRejectedValue(new Error('pod not found'));
      service['waitForExecutionOutcome'] = jest
        .fn()
        .mockImplementation(
          async (
            _pod,
            _workspace,
            _timeout,
            _evidence,
            collect: () => Promise<void>,
          ) => {
            service['shutdownDeletedRunIds'].add('run-8');
            await collect();
            return { exitCode: 0, timedOut: false, podLost: false };
          },
        );
      service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        runId: 'run-8',
        extractFromContainer: '/tmp/report',
        extractToHost: '/tmp/host-report',
      });
      expect(result).toMatchObject({
        success: false,
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
      });
    });

    describe('pod that never starts', () => {
      const runWithPendingPod = async (
        podAfterDelete: unknown,
        outcome = { exitCode: 124, timedOut: true, podLost: false },
        podAfterJobDelete?: unknown,
      ) => {
        const deleteNamespacedJob = jest.fn().mockResolvedValue({});
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
          deleteNamespacedJob,
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        const readNamespacedPod =
          podAfterDelete instanceof Error
            ? jest.fn().mockRejectedValue(podAfterDelete)
            : jest.fn().mockResolvedValue(podAfterDelete);
        if (podAfterJobDelete instanceof Error) {
          readNamespacedPod
            .mockResolvedValueOnce(podAfterDelete)
            .mockRejectedValueOnce(podAfterJobDelete);
        } else if (podAfterJobDelete) {
          readNamespacedPod
            .mockResolvedValueOnce(podAfterDelete)
            .mockResolvedValueOnce(podAfterJobDelete);
        }
        service['coreApi'] = {
          readNamespacedPod,
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['podTerminatingPollMs'] = 0;
        service['createExecutionSecret'] = jest
          .fn()
          .mockResolvedValue(undefined);
        service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
        service['startLogStreamWithReconnect'] = jest
          .fn()
          .mockReturnValue(new AbortController());
        service['fetchPodLogsSnapshot'] = jest
          .fn()
          .mockResolvedValue({ stdout: '' });
        service['waitForExecutionOutcome'] = jest
          .fn()
          .mockResolvedValue(outcome);
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        const result = await service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          runId: 'run-pending',
        });
        return { result, deleteNamespacedJob, readNamespacedPod };
      };

      const pending = { status: { phase: 'Pending' } };
      const terminating = {
        metadata: { deletionTimestamp: new Date() },
        status: { phase: 'Pending' },
      };
      const gone = Object.assign(new Error('pods "pod" not found'), {
        code: 404,
      });

      it.each([
        ['is terminating after the Job delete', terminating],
        ['is gone after the Job delete', gone],
      ])(
        're-queues a timed-out Pending run whose pod %s',
        async (_label, after) => {
          const { result, deleteNamespacedJob } = await runWithPendingPod(
            pending,
            undefined,
            after,
          );
          expect(deleteNamespacedJob).toHaveBeenCalledWith(
            expect.objectContaining({ propagationPolicy: 'Foreground' }),
          );
          expect(result).toMatchObject({
            success: false,
            capacityExhausted: true,
            started: false,
            timedOut: false,
            billableMs: 0,
            error: EXECUTION_QUOTA_ERROR,
          });
        },
      );

      it('keeps the timeout result when the pod never starts terminating', async () => {
        const { result, readNamespacedPod } = await runWithPendingPod(pending);
        expect(readNamespacedPod).toHaveBeenCalledTimes(6);
        expect(result.capacityExhausted).toBeUndefined();
        expect(result).toMatchObject({ success: false, timedOut: true });
      });

      it('keeps the timeout result when the egress-wait init container cannot pull its image', async () => {
        const { result } = await runWithPendingPod({
          status: {
            phase: 'Pending',
            initContainerStatuses: [
              {
                name: 'egress-wait',
                state: { waiting: { reason: 'ImagePullBackOff' } },
              },
            ],
          },
        });
        expect(result.capacityExhausted).toBeUndefined();
        expect(result).toMatchObject({ success: false, timedOut: true });
      });

      it.each([
        [
          'the execution container started after the last poll',
          {
            status: {
              containerStatuses: [
                { name: 'execution', state: { running: { startedAt: 'x' } } },
              ],
            },
          },
        ],
        ['the pod cannot be read', new Error('connect ECONNREFUSED')],
        // A gone pod may have run and been removed, so it proves nothing.
        [
          'the pod is already gone before the Job is deleted',
          Object.assign(new Error('pods "pod" not found'), { code: 404 }),
        ],
        // Only a structured 404 counts; a 500 whose text contains "404" is an error.
        [
          'a read fails with "404" in its text',
          new Error('HTTP 500 req 9f404a'),
        ],
        [
          'the image cannot be pulled',
          {
            status: {
              containerStatuses: [
                {
                  name: 'execution',
                  state: { waiting: { reason: 'ImagePullBackOff' } },
                },
              ],
            },
          },
        ],
      ])('keeps the timeout result when %s', async (_label, pod) => {
        const { result } = await runWithPendingPod(pod);
        expect(result.capacityExhausted).toBeUndefined();
        expect(result).toMatchObject({ success: false, timedOut: true });
        expect(result.error).toContain('timed out');
      });

      it('keeps the timeout result when the container starts between the read and the delete', async () => {
        const started = {
          status: {
            containerStatuses: [
              { name: 'execution', state: { terminated: { exitCode: 0 } } },
            ],
          },
        };
        const second = await runWithPendingPod(
          { status: { phase: 'Pending' } },
          undefined,
          started,
        );
        expect(second.deleteNamespacedJob).toHaveBeenCalledTimes(1);
        expect(second.result.capacityExhausted).toBeUndefined();
        expect(second.result).toMatchObject({ success: false, timedOut: true });
      });

      it('keeps the timeout result for a Pending pod already bound to a node', async () => {
        const { result, deleteNamespacedJob } = await runWithPendingPod({
          spec: { nodeName: 'node-1' },
          status: { phase: 'Pending' },
        });
        expect(deleteNamespacedJob).not.toHaveBeenCalled();
        expect(result.capacityExhausted).toBeUndefined();
        expect(result).toMatchObject({ success: false, timedOut: true });
      });

      it.each([
        [
          'a terminating pod that was bound after the first read',
          {
            metadata: { deletionTimestamp: new Date() },
            spec: { nodeName: 'node-1' },
            status: { phase: 'Pending' },
          },
        ],
        ['a Failed pod', { status: { phase: 'Failed' } }],
      ])('keeps the timeout result for %s', async (_label, after) => {
        const { result } = await runWithPendingPod(pending, undefined, after);
        expect(result.capacityExhausted).toBeUndefined();
        expect(result).toMatchObject({ success: false, timedOut: true });
      });

      it('keeps the timeout result for a Failed pod before the Job delete', async () => {
        const { result, deleteNamespacedJob } = await runWithPendingPod({
          status: { phase: 'Failed' },
        });
        expect(deleteNamespacedJob).not.toHaveBeenCalled();
        expect(result.capacityExhausted).toBeUndefined();
      });

      it.each([
        'ErrImageNeverPull',
        'RunContainerError',
        'ContainerStatusUnknown',
      ])(
        'keeps the timeout result when the container reports %s',
        async (reason) => {
          const { result } = await runWithPendingPod({
            status: {
              phase: 'Pending',
              containerStatuses: [
                { name: 'execution', state: { waiting: { reason } } },
              ],
            },
          });
          expect(result.capacityExhausted).toBeUndefined();
          expect(result).toMatchObject({ success: false, timedOut: true });
        },
      );

      it('bills a container seen running while the pod was being confirmed', async () => {
        const startedAt = new Date(Date.now() - 5_000).toISOString();
        const { result } = await runWithPendingPod(pending, undefined, {
          status: {
            phase: 'Running',
            containerStatuses: [
              { name: 'execution', state: { running: { startedAt } } },
            ],
          },
        });
        expect(result.capacityExhausted).toBeUndefined();
        expect(result.started).toBe(true);
        expect(result.billableMs).toBeGreaterThanOrEqual(4_000);
      });

      it('does not delete the Job to find out when the container had already started', async () => {
        const { result, deleteNamespacedJob } = await runWithPendingPod({
          status: {
            containerStatuses: [
              { name: 'execution', state: { running: { startedAt: 'x' } } },
            ],
          },
        });
        expect(deleteNamespacedJob).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: false, timedOut: true });
      });

      it('does not re-queue a run that finished or was not timed out', async () => {
        const { result, deleteNamespacedJob } = await runWithPendingPod(
          { status: { phase: 'Pending' } },
          { exitCode: 1, timedOut: false, podLost: false },
        );
        expect(deleteNamespacedJob).not.toHaveBeenCalled();
        expect(result.capacityExhausted).toBeUndefined();
      });
    });

    it('logs artifact extraction failure text only on a [run-output] line', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      service['batchApi'] = {
        createNamespacedJob: jest
          .fn()
          .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['createExecutionSecret'] = jest.fn().mockResolvedValue(undefined);
      service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
      service['startLogStreamWithReconnect'] = jest
        .fn()
        .mockReturnValue(new AbortController());
      service['extractPodArtifacts'] = jest
        .fn()
        .mockRejectedValue(
          new Error('tar extraction failed: /reports/john-smith.png'),
        );
      service['waitForExecutionOutcome'] = jest
        .fn()
        .mockImplementation(
          async (
            _pod,
            _workspace,
            _timeout,
            _evidence,
            collect: () => Promise<void>,
          ) => {
            await collect();
            return { exitCode: 0, timedOut: false, podLost: false };
          },
        );
      service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
      await service
        .executeInContainer(null, ['node'], {
          ...defaultOptions,
          runId: 'run-9',
          extractFromContainer: '/tmp/report',
          extractToHost: '/tmp/host-report',
        })
        .catch(() => undefined);
      const lines = errorSpy.mock.calls.map(([m]) => String(m));
      expect(lines).toContainEqual(
        expect.stringMatching(
          /^Failed to extract pod artifacts after \d+ms \(Error\)$/,
        ),
      );
      const quoting = lines.filter((l) => l.includes('john-smith'));
      expect(quoting).toEqual([
        '[run-output] Failed to extract pod artifacts: tar extraction failed: /reports/john-smith.png',
      ]);
      errorSpy.mockRestore();
    });

    it('tracks a synthetic check without a run id so shutdown interrupts and deletes it', async () => {
      service['batchApi'] = {
        createNamespacedJob: jest
          .fn()
          .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['createExecutionSecret'] = jest.fn().mockResolvedValue(undefined);
      service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
      service['startLogStreamWithReconnect'] = jest
        .fn()
        .mockReturnValue(new AbortController());
      service['fetchPodLogsSnapshot'] = jest
        .fn()
        .mockResolvedValue({ stdout: '' });
      const deleteJob = jest.fn().mockResolvedValue(undefined);
      service['deleteExecutionJob'] = deleteJob;
      let trackedKey = '';
      service['waitForExecutionOutcome'] = jest
        .fn()
        .mockImplementation(async () => {
          [trackedKey] = [...service['runningJobs'].keys()];
          expect(trackedKey).toMatch(/^job:/);
          // Shutdown's cleanup deletes every tracked Job and marks it.
          service['shutdownDeletedRunIds'].add(trackedKey);
          return { exitCode: 137, timedOut: false, podLost: true };
        });

      const result = await service.executeInContainer(
        null,
        ['node'],
        defaultOptions,
      );

      expect(result).toMatchObject({
        success: false,
        interrupted: true,
        cancelled: false,
        error: WORKER_INTERRUPTED_ERROR,
      });
      expect(service['runningJobs'].has(trackedKey)).toBe(false);
      expect(service['shutdownDeletedRunIds'].has(trackedKey)).toBe(false);
    });

    it('registers the Job before awaiting its Secrets so a drain ending meanwhile can delete it', async () => {
      service['batchApi'] = {
        createNamespacedJob: jest
          .fn()
          .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      let failSecret!: (error: Error) => void;
      service['createExecutionSecret'] = jest.fn().mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            failSecret = reject;
          }),
      );
      service['waitForExecutionPod'] = jest.fn();
      service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);

      const running = service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        runId: 'run-10',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(service['runningJobs'].get('run-10')).toBeDefined();

      // Shutdown's cleanup marks and deletes the registered Job; the pending Secret then fails.
      service['shutdownDeletedRunIds'].add('run-10');
      failSecret(new Error('owner Job is gone'));
      const result = await running;

      expect(result).toMatchObject({
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
        // The Secrets never completed, so the container provably did not start.
        started: false,
      });
      expect(service['runningJobs'].has('run-10')).toBe(false);
    });

    it('deletes jobs still alive once the drain window passes', async () => {
      jest.useFakeTimers();
      try {
        const deleteJob = jest
          .spyOn(service as any, 'deleteExecutionJob')
          .mockResolvedValue(undefined);
        (service as any).runningJobs.set('run-2', 'job-2');
        const destroyed = service.onModuleDestroy();
        await jest.advanceTimersByTimeAsync(21_000);
        await destroyed;
        expect(deleteJob).toHaveBeenCalledWith('job-2');
        expect(service['shutdownDeletedRunIds'].has('run-2')).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('backend configuration', () => {
    it('initializes kubernetes clients on startup', async () => {
      const ensureClients = jest.spyOn(
        service as any,
        'ensureKubernetesClients',
      );
      await service.onModuleInit();
      expect(ensureClients).toHaveBeenCalled();
    });

    it('keeps a reserved execution deadline free of artifact grace', () => {
      const manifest = service['buildExecutionJob']({
        jobName: 'sc-quota',
        workspace: '/tmp/run',
        workingDir: '/tmp',
        limits: {
          valid: true,
          timeoutMs: 30_000,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
        },
        options: { ...defaultOptions, hardDeadlineMs: 10_999 },
      });
      expect(manifest.spec?.activeDeadlineSeconds).toBe(10);
    });

    it('bounds execution pod ephemeral storage and tmp volume size', () => {
      const manifest = (service as any).buildExecutionJob({
        jobName: 'sc-exec-test',
        workspace: '/tmp/supercheck/run-test',
        shellScript: 'node test.js',
        workingDir: '/tmp',
        limits: {
          timeoutMs: 30000,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
        },
        options: {
          ...defaultOptions,
          runId: '018f0000-0000-7000-8000-000000000001',
        },
      });

      const container = manifest.spec.template.spec.containers[0];
      expect(container.resources.requests['ephemeral-storage']).toBe('1Gi');
      expect(container.resources.limits['ephemeral-storage']).toBe('8Gi');
      expect(manifest.spec.template.spec.volumes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'tmp',
            emptyDir: { sizeLimit: '8Gi' },
          }),
        ]),
      );
    });

    // The self-hosted docs allow 4 workers per server, and a synthetic check can run beside them.
    it.each([
      ['Playwright', { memoryLimitMb: 2048, cpuLimit: 1.5 }],
      ['k6', { memoryLimitMb: 1536, cpuLimit: 1 }],
    ])(
      'fits four %s runs and a check in the quota of setup-k3s.sh',
      (_name, limits) => {
        const setup = jest
          .requireActual<typeof import('fs')>('fs')
          .readFileSync(
            join(__dirname, '../../../../deploy/docker/setup-k3s.sh'),
            'utf8',
          );
        const units: Record<string, number> = { m: 0.001, Gi: 1024 };
        const amount = (value: string) =>
          parseFloat(value) * (units[value.replace(/[\d.]/g, '')] ?? 1);
        const setting = (name: string) =>
          amount(new RegExp(`${name}: "(.+)"`).exec(setup)![1]);

        const { template } = (service as any).buildExecutionJob({
          jobName: 'sc-quota-fit',
          workspace: '/tmp/run',
          workingDir: '/tmp',
          limits: { valid: true, timeoutMs: 30_000, ...limits },
          options: defaultOptions,
        }).spec;
        const { requests, limits: caps } =
          template.spec.containers[0].resources;
        // The quota also counts the RuntimeClass overhead of every pod.
        const cpu = setting('podFixed:\\s+memory: ".+"\\s+cpu');
        const memory = setting('podFixed:\\s+memory');

        const runsThatFit = {
          'requests.cpu':
            setting('requests.cpu') / (amount(requests.cpu) + cpu),
          'requests.memory':
            setting('requests.memory') / (amount(requests.memory) + memory),
          'limits.cpu': setting('limits.cpu') / (amount(caps.cpu) + cpu),
          'limits.memory':
            setting('limits.memory') / (amount(caps.memory) + memory),
          pods: setting('pods'),
          jobs: setting('count/jobs.batch'),
        };
        const tooSmall = Object.entries(runsThatFit).filter(([, n]) => n < 5);
        expect(tooSmall).toEqual([]);
      },
    );

    it('fails startup when ephemeral storage exceeds the admission ceiling', () => {
      expect(
        () =>
          new ContainerExecutorService(
            {
              get: jest.fn((key: string, defaultValue?: string) => {
                const config: Record<string, string> = {
                  WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
                  EXECUTION_EPHEMERAL_STORAGE_LIMIT: '11Gi',
                  EXECUTION_MAX_EPHEMERAL_STORAGE_LIMIT: '10Gi',
                };
                return config[key] ?? defaultValue;
              }),
            } as any,
            {
              isCancelled: jest.fn().mockResolvedValue(false),
              clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
            } as any,
          ),
      ).toThrow('EXECUTION_EPHEMERAL_STORAGE_LIMIT (11Gi) exceeds');
    });
  });

  describe('input validation', () => {
    it('rejects non-null scriptPath (legacy mode)', async () => {
      const result = await service.executeInContainer(
        '/tmp/test.ts',
        ['node'],
        defaultOptions,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Legacy execution mode not supported');
    });

    it('rejects missing inlineScriptContent', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        inlineScriptFileName: 'test.ts',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Missing inline script content');
    });

    it('rejects missing inlineScriptFileName', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        inlineScriptContent: 'console.log("hi")',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Missing script filename');
    });

    it('rejects invalid additional file paths', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        additionalFiles: {
          '../../../etc/passwd': 'bad',
        },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('must not escape the execution workspace');
    });

    it('rejects ensureDirectories paths outside the execution workspace', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        ensureDirectories: ['/etc/supercheck'],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        'must stay within the execution workspace',
      );
    });

    it('rejects extractFromContainer without extractToHost', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        extractFromContainer: '/tmp/report',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid extraction configuration');
    });

    it('rejects extractFromContainer paths outside the execution workspace', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        extractFromContainer: '/etc/passwd',
        extractToHost: '/tmp/output',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('extractFromContainer');
    });
  });

  describe('resource limits', () => {
    it('rejects memory below 128MB', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        memoryLimitMb: 32,
      });

      expect(result.success).toBe(false);
      expect(result.stderr).toContain('memoryLimitMb');
      expect(result.stderr).toContain('below minimum');
    });

    it('rejects CPU above 4', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        cpuLimit: 8,
      });

      expect(result.success).toBe(false);
      expect(result.stderr).toContain('cpuLimit');
      expect(result.stderr).toContain('exceeds maximum');
    });

    it('rejects resources above the shipped execution LimitRange', () => {
      expect(
        service.validateResourceLimits({
          memoryLimitMb: 3435,
          cpuLimit: 1,
          timeoutMs: 30_000,
        }),
      ).toMatchObject({ valid: false });
      expect(
        service.validateResourceLimits({
          memoryLimitMb: 512,
          cpuLimit: 2.1,
          timeoutMs: 30_000,
        }),
      ).toMatchObject({ valid: false });
    });

    it('rejects non-finite resource limits', async () => {
      const result = await service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        memoryLimitMb: Number.NaN,
      });

      expect(result.success).toBe(false);
      expect(result.stderr).toContain('finite number');
    });
  });

  describe('Kubernetes exec socket lifecycle', () => {
    it('resolves immediately when the socket closed before listeners attached', async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 3,
        close: jest.fn(),
      });

      await expect(
        (service as any).waitForExecSocket(socket, 'short exec'),
      ).resolves.toBeUndefined();
    });

    it.each([
      [
        'a WebSocket error event',
        { type: 'error', message: 'Unexpected server response: 403' },
        'Unexpected server response: 403',
      ],
      ['an Error', new Error('exec timed out'), 'exec timed out'],
      ['a plain value', 'refused', 'refused'],
    ])(
      'logs the reason when the exec fails with %s',
      async (_label, reason, message) => {
        const warn = jest.spyOn((service as any).logger, 'warn');
        (service as any).execClient = {
          exec: jest.fn().mockRejectedValue(reason),
        };

        await expect(
          (service as any).readExecutionExitCode('execution-pod', '/tmp/exit'),
        ).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          `Exit code read via exec failed for execution-pod (will retry silently): ${message}`,
        );
      },
    );

    it('waits for a close event from an open socket', async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        close: jest.fn(),
      });
      const completion = (service as any).waitForExecSocket(
        socket,
        'streaming exec',
      );

      socket.readyState = 3;
      socket.emit('close');

      await expect(completion).resolves.toBeUndefined();
    });

    it('uses the configured artifact socket timeout for tar capture', async () => {
      const configuredService = new ContainerExecutorService(
        {
          get: jest.fn((key: string, defaultValue?: string) => {
            const config: Record<string, string> = {
              WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
              EXECUTION_ARTIFACT_SOCKET_TIMEOUT_MS: '123456',
            };
            return config[key] ?? defaultValue;
          }),
        } as any,
        {
          isCancelled: jest.fn().mockResolvedValue(false),
          clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
        } as any,
      );
      const socket = Object.assign(new EventEmitter(), {
        readyState: 3,
        close: jest.fn(),
      });
      (configuredService as any).execClient = {
        // The last argument receives the command's exit status.
        exec: jest.fn((...args: unknown[]) => {
          (args.at(-1) as (status: unknown) => void)({ status: 'Success' });
          return Promise.resolve(socket);
        }),
      };
      const waitForExecSocket = jest.spyOn(
        configuredService as any,
        'waitForExecSocket',
      );

      await expect(
        (configuredService as any).capturePodTarStream(
          'execution-pod',
          '/tmp/supercheck/run-test/report',
        ),
      ).resolves.toEqual(Buffer.alloc(0));
      expect(waitForExecSocket).toHaveBeenCalledWith(
        socket,
        'artifact extraction from pod execution-pod',
        123456,
      );
    });
  });

  describe('hasActiveExecution', () => {
    function failingApi() {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = {
        listNamespacedJob: jest
          .fn()
          .mockRejectedValue(new Error('apiserver down')),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
    }

    it('assumes a run is active while Kubernetes cannot be queried', async () => {
      failingApi();
      await expect(service.hasActiveExecution('run-1')).resolves.toBe(true);
      await expect(
        service.hasActiveExecution('run-1', { boundUncertainty: true }),
      ).resolves.toBe(true);
    });

    it.each([
      ['stops the live Jobs of a cancelled run', true, [['live'], ['live']]],
      ['leaves the Jobs of any other run alone', false, []],
    ])('%s', async (_name, cancelled, deleted) => {
      const listNamespacedJob = jest.fn().mockResolvedValue({
        items: [
          { metadata: { name: 'live' }, status: { active: 1 } },
          { metadata: { name: 'done' }, status: { succeeded: 1 } },
        ],
      });
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = { listNamespacedJob } as unknown as NonNullable<
        (typeof service)['batchApi']
      >;
      // A failed delete is tried again on the caller's next look.
      const deleteExecutionJob = jest.fn().mockResolvedValue(false);
      service['deleteExecutionJob'] = deleteExecutionJob;
      const isCancelled = jest
        .spyOn(service['cancellationService'], 'isCancelled')
        .mockResolvedValue(cancelled);
      // Still active: the caller looks again, and closes the run once the Job is gone.
      await expect(service.hasActiveExecution('run-7')).resolves.toBe(true);
      await expect(service.hasActiveExecution('run-7')).resolves.toBe(true);
      expect(listNamespacedJob).toHaveBeenCalledWith(
        expect.objectContaining({
          labelSelector: 'supercheck.io/run-id=run-7',
        }),
      );
      expect(isCancelled).toHaveBeenCalledWith('run-7');
      expect(deleteExecutionJob.mock.calls).toEqual(deleted);
      listNamespacedJob.mockResolvedValue({ items: [] });
      await expect(service.hasActiveExecution('run-7')).resolves.toBe(false);
    });

    it('does not wait for a cancellation lookup that never answers', async () => {
      service['listLiveJobs'] = jest
        .fn()
        .mockResolvedValue([{ metadata: { name: 'live' } }]);
      const deleteExecutionJob = jest.fn();
      service['deleteExecutionJob'] = deleteExecutionJob;
      jest
        .spyOn(service['cancellationService'], 'isCancelled')
        .mockReturnValue(new Promise(() => undefined));
      service['sleep'] = jest.fn().mockResolvedValue(undefined);
      await expect(service.hasActiveExecution('run-7')).resolves.toBe(true);
      expect(deleteExecutionJob).not.toHaveBeenCalled();
    });

    it('fails loudly after a prolonged outage instead of delaying forever', async () => {
      failingApi();
      for (let i = 0; i < 29; i++) {
        await expect(
          service.hasActiveExecution('run-2', { boundUncertainty: true }),
        ).resolves.toBe(true);
      }
      await expect(
        service.hasActiveExecution('run-2', { boundUncertainty: true }),
      ).rejects.toThrow(/Unable to verify Kubernetes execution state/);
    });

    it('never throws for unbounded callers such as the stalled-run sweep', async () => {
      failingApi();
      for (let i = 0; i < 40; i++) {
        await expect(service.hasActiveExecution('run-3')).resolves.toBe(true);
      }
    });

    it('resets the uncertainty count once Kubernetes answers', async () => {
      failingApi();
      for (let i = 0; i < 29; i++) {
        await service.hasActiveExecution('run-4', { boundUncertainty: true });
      }
      service['batchApi'] = {
        listNamespacedJob: jest.fn().mockResolvedValue({ items: [] }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      await expect(
        service.hasActiveExecution('run-4', { boundUncertainty: true }),
      ).resolves.toBe(false);
      failingApi();
      await expect(
        service.hasActiveExecution('run-4', { boundUncertainty: true }),
      ).resolves.toBe(true);
    });
  });

  describe('first run without a cluster', () => {
    const refused = () =>
      Object.assign(new Error('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6443'), {
          code: 'ECONNREFUSED',
        }),
      });

    it('keeps the long tolerance for a run that already started', async () => {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = {
        listNamespacedJob: jest.fn().mockRejectedValue(refused()),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      const runStarted = jest.fn().mockResolvedValue(true);
      for (let i = 0; i < 29; i++) {
        await expect(
          service.hasActiveExecution('run-live', {
            boundUncertainty: true,
            runStarted,
          }),
        ).resolves.toBe(true);
      }
      await expect(
        service.hasActiveExecution('run-live', {
          boundUncertainty: true,
          runStarted,
        }),
      ).rejects.toThrow(/after 30 attempts/);
    });

    it('counts a run as started when runStarted rejects', async () => {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = {
        listNamespacedJob: jest.fn().mockRejectedValue(refused()),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      const opts = {
        boundUncertainty: true,
        runStarted: jest.fn().mockRejectedValue(new Error('db down')),
      };
      for (let i = 0; i < 29; i++) {
        await expect(
          service.hasActiveExecution('run-dbdown', opts),
        ).resolves.toBe(true);
      }
    });

    it('flags only the never-claimed bound as a fast fail, so a claimed run still fails after the full tolerance', async () => {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = {
        listNamespacedJob: jest.fn().mockRejectedValue(refused()),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      jest
        .spyOn(service['logger'], 'error')
        .mockImplementation(() => undefined);
      const run = async (id: string, started: boolean, n: number) => {
        const opts = {
          boundUncertainty: true,
          runStarted: async () => started,
        };
        for (let i = 0; i < n; i++) await service.hasActiveExecution(id, opts);
        return service.hasActiveExecution(id, opts).catch((e) => e);
      };
      expect(await run('r-new', false, 2)).toMatchObject({ fastFail: true });
      expect(await run('r-claimed', true, 29)).toMatchObject({
        fastFail: false,
      });
    });

    it('fails fast, loudly, when an unstarted run cannot reach the API', async () => {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = {
        listNamespacedJob: jest.fn().mockRejectedValue(refused()),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      const error = jest
        .spyOn(service['logger'], 'error')
        .mockImplementation(() => undefined);
      const opts = {
        boundUncertainty: true,
        runStarted: jest.fn().mockResolvedValue(false),
      };
      for (let i = 0; i < 2; i++) {
        await service.hasActiveExecution('run-new', opts);
      }
      await expect(service.hasActiveExecution('run-new', opts)).rejects.toThrow(
        /after 3 attempts/,
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(/run-new.*setup-k3s\.sh/),
      );
    });

    it('keeps the long tolerance when the API refuses after it has answered once', async () => {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      const listNamespacedJob = jest
        .fn()
        .mockResolvedValueOnce({ items: [] })
        .mockRejectedValue(refused());
      service['batchApi'] = {
        listNamespacedJob,
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      const opts = {
        boundUncertainty: true,
        runStarted: async () => false,
      };
      await service.hasActiveExecution('run-warm', opts);
      for (let i = 0; i < 29; i++) {
        await expect(
          service.hasActiveExecution('run-warm', opts),
        ).resolves.toBe(true);
      }
      await expect(
        service.hasActiveExecution('run-warm', opts),
      ).rejects.toThrow(/after 30 attempts/);
    });

    it('fails fast when the Kubernetes API refuses connections', async () => {
      service['ensureKubernetesClients'] = jest
        .fn()
        .mockResolvedValue(undefined);
      service['batchApi'] = {
        listNamespacedJob: jest.fn().mockRejectedValue(refused()),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      for (let i = 0; i < 2; i++) {
        await expect(
          service.hasActiveExecution('run-refused', {
            boundUncertainty: true,
            runStarted: async () => false,
          }),
        ).resolves.toBe(true);
      }
      await expect(
        service.hasActiveExecution('run-refused', {
          boundUncertainty: true,
          runStarted: async () => false,
        }),
      ).rejects.toThrow(/after 3 attempts/);
    });

    describe('kubeconfig', () => {
      const original = process.env.KUBECONFIG;
      const target = '/run/secrets/supercheck-kubeconfig';
      beforeEach(() => {
        service['kubeConfig'] = null;
        (
          service['ensureKubernetesClients'] as unknown as jest.SpyInstance
        ).mockRestore();
      });
      afterEach(() => {
        if (original === undefined) delete process.env.KUBECONFIG;
        else process.env.KUBECONFIG = original;
      });

      it('skips the kubeconfig file check in-cluster', async () => {
        process.env.KUBECONFIG = target;
        process.env.KUBERNETES_SERVICE_HOST = '10.43.0.1';
        (fsPromises.stat as jest.Mock).mockRejectedValue(new Error('ENOENT'));
        try {
          await service['ensureKubernetesClients']().catch(() => undefined);
          expect(fsPromises.stat).not.toHaveBeenCalled();
        } finally {
          delete process.env.KUBERNETES_SERVICE_HOST;
        }
      });

      it.each([
        ['a directory', () => Promise.resolve({ isFile: () => false })],
        ['missing', () => Promise.reject(new Error('ENOENT'))],
      ])(
        'logs one clear line and keeps running when the kubeconfig is %s',
        async (_kind, stat) => {
          process.env.KUBECONFIG = target;
          (fsPromises.stat as jest.Mock).mockImplementation(stat);
          const error = jest
            .spyOn(service['logger'], 'error')
            .mockImplementation(() => undefined);
          await expect(service.onModuleInit()).resolves.toBeUndefined();
          expect(error).toHaveBeenCalledTimes(1);
          expect(error).toHaveBeenCalledWith(
            `kubeconfig missing at ${target}; run setup-k3s.sh on the host, then restart the worker`,
          );
        },
      );
    });
  });

  describe('kubernetes execution', () => {
    it('reports a failed egress-wait init container as an unstarted infrastructure error', async () => {
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockResolvedValue({
          status: {
            initContainerStatuses: [
              {
                name: 'egress-wait',
                state: { terminated: { exitCode: 78, reason: 'Error' } },
              },
            ],
            containerStatuses: [
              {
                name: 'execution',
                state: { waiting: { reason: 'PodInitializing' } },
              },
            ],
          },
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      const evidence = { startedAtMs: null, finishedAtMs: null };
      const outcome = await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        1000,
        evidence,
        jest.fn(),
      );
      expect(outcome).toMatchObject({
        exitCode: 78,
        timedOut: false,
        message: expect.stringContaining('Infrastructure error'),
      });
      expect(evidence.startedAtMs).toBeNull();
    });

    it('retains the numeric exit-code fallback for a generic Kubernetes Error', async () => {
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockResolvedValue({
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: { terminated: { exitCode: 1, reason: 'Error' } },
              },
            ],
          },
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      const outcome = await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        1000,
        { startedAtMs: null, finishedAtMs: null },
        jest.fn(),
      );
      expect(outcome).toMatchObject({ exitCode: 1, message: undefined });
    });

    it.each([
      [
        'taken off its machine before its script finished',
        143,
        null,
        true,
        'Terminated',
      ],
      [
        'taken off its machine after its script finished',
        1,
        1,
        false,
        'Terminated',
      ],
      ['taken off its machine after it passed', 0, null, false, 'Terminated'],
      ['evicted before its script finished', 143, null, true, 'Evicted'],
    ])(
      'reads the outcome of a pod %s',
      async (_name, exitCode, marker, podLost, reason) => {
        const running = {
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: { running: { startedAt: new Date() } },
              },
            ],
          },
        };
        const stopped = {
          status: {
            reason,
            conditions: [{ type: 'DisruptionTarget', status: 'True' }],
            containerStatuses: [
              {
                name: 'execution',
                state: { terminated: { exitCode, reason: 'Error' } },
              },
            ],
          },
        };
        service['coreApi'] = {
          readNamespacedPod: jest
            .fn()
            .mockResolvedValueOnce(running)
            .mockResolvedValue(stopped),
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
        service['readExecutionExitCode'] = jest.fn().mockResolvedValue(marker);
        const outcome = await service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          5000,
          { startedAtMs: null, finishedAtMs: null },
          jest.fn().mockResolvedValue(undefined),
        );
        expect(outcome).toMatchObject({
          exitCode,
          podLost,
          evicted: reason === 'Evicted',
        });
      },
    );

    // Kubernetes marks the pod of a machine that shuts down a moment after its container ended.
    const ended = (
      exitCode: number,
      reason: string,
      extra: Record<string, unknown> = {},
      metadata: Record<string, unknown> = {},
    ) => ({
      metadata,
      status: {
        ...extra,
        containerStatuses: [
          {
            name: 'execution',
            state: {
              terminated: { exitCode, reason, startedAt: new Date() },
            },
          },
        ],
      },
    });
    const disrupted = {
      conditions: [{ type: 'DisruptionTarget', status: 'True' }],
    };
    it('ends the run before the wait for the second read, so that wait is not billed', async () => {
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockResolvedValue(ended(137, 'Error')),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      const seen = { startedAtMs: null, finishedAtMs: null };
      const finishedBeforeWait: unknown[] = [];
      service['sleep'] = jest.fn(async () => {
        finishedBeforeWait.push(seen.finishedAtMs);
      });
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
      await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        5000,
        seen,
        jest.fn().mockResolvedValue(undefined),
      );
      expect(finishedBeforeWait.at(-1)).toEqual(expect.any(Number));
    });
    const gone = Object.assign(new Error('gone'), { code: 404 });
    const away = Object.assign(new Error('away'), { code: 503 });
    it.each([
      [
        'marked late',
        ended(143, 'Error'),
        ended(143, 'Error', disrupted),
        true,
        2,
      ],
      ['removed right after', ended(137, 'Error'), gone, true, 2],
      [
        'killed by its own script',
        ended(137, 'Error'),
        ended(137, 'Error'),
        false,
        2,
      ],
      ['whose second read fails', ended(137, 'Error'), away, false, 2],
      [
        'out of memory',
        ended(137, 'OOMKilled'),
        ended(137, 'OOMKilled'),
        false,
        1,
      ],
      [
        'that failed by itself',
        ended(1, 'Error'),
        ended(1, 'Error', disrupted),
        false,
        1,
      ],
      [
        'we deleted ourselves',
        ended(137, 'Error', {}, { deletionTimestamp: new Date() }),
        gone,
        false,
        1,
      ],
    ])(
      'looks again before it blames the script of a pod %s',
      async (_name, first, second, podLost, reads) => {
        const readNamespacedPod = jest.fn().mockResolvedValueOnce(first);
        if (second instanceof Error)
          readNamespacedPod.mockRejectedValue(second);
        else readNamespacedPod.mockResolvedValue(second);
        service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
          (typeof service)['coreApi']
        >;
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
        const outcome = await service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          5000,
          { startedAtMs: null, finishedAtMs: null },
          jest.fn().mockResolvedValue(undefined),
        );
        expect(outcome).toMatchObject({ podLost, timedOut: false });
        expect(readNamespacedPod).toHaveBeenCalledTimes(reads);
      },
    );

    it.each([
      ['still present', ended(137, 'Error')],
      ['gone on recheck', gone],
    ])(
      'keeps the original termination time when the pod is %s',
      async (_name, second) => {
        const endedAt = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(endedAt);
        const readNamespacedPod = jest
          .fn()
          .mockResolvedValueOnce(ended(137, 'Error'));
        if (second instanceof Error)
          readNamespacedPod.mockRejectedValue(second);
        else readNamespacedPod.mockResolvedValue(second);
        service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
          (typeof service)['coreApi']
        >;
        service['sleep'] = jest.fn(async () => {
          clock.mockReturnValue(endedAt + 5_000);
        });
        try {
          const outcome = await service['waitForExecutionOutcome'](
            'pod',
            '/tmp/run',
            60_000,
            { startedAtMs: null, finishedAtMs: null },
            jest.fn(),
          );
          expect(outcome.endedAtMs).toBe(endedAt);
        } finally {
          clock.mockRestore();
        }
      },
    );

    it('checks for a missing pod before the delay would cross the Job deadline', async () => {
      const now = Date.now();
      service['coreApi'] = {
        readNamespacedPod: jest
          .fn()
          .mockResolvedValueOnce(ended(137, 'Error'))
          .mockRejectedValue(gone),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      service['sleep'] = jest.fn().mockResolvedValue(undefined);
      const outcome = await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        60_000,
        { startedAtMs: now - 1000, finishedAtMs: null },
        jest.fn(),
        0,
        now + 3000,
      );
      expect(service['sleep']).not.toHaveBeenCalled();
      expect(outcome.missingAtMs).toBeLessThan(now + 3000);
    });

    it('reports a pod that no longer exists as lost and bills only the time it ran', async () => {
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockRejectedValue(
          Object.assign(new Error('HTTP-Code: 404 Message: NotFound'), {
            code: 404,
          }),
        ),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      const evidence = { startedAtMs: Date.now() - 5000, finishedAtMs: null };
      const outcome = await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        5000,
        evidence,
        jest.fn(),
      );
      expect(outcome).toMatchObject({ podLost: true, timedOut: false });
      expect(evidence.finishedAtMs).not.toBeNull();
    });

    describe('while the Kubernetes API is away for a moment', () => {
      const apiErrors: Array<[string, Error]> = [
        [
          'a reset connection',
          Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        ],
        [
          'a leader change',
          Object.assign(new Error('etcdserver: leader changed'), { code: 500 }),
        ],
        [
          'throttling',
          Object.assign(new Error('Too Many Requests'), { code: 429 }),
        ],
      ];
      const pod = (state: object) => ({
        status: { containerStatuses: [{ name: 'execution', state }] },
      });
      const running = pod({ running: { startedAt: new Date() } });
      const finished = pod({ terminated: { exitCode: 0 } });

      beforeEach(() => {
        service['sleep'] = jest.fn().mockResolvedValue(undefined);
        service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
      });

      it.each(apiErrors)(
        'keeps a running test through %s',
        async (_n, error) => {
          service['coreApi'] = {
            readNamespacedPod: jest
              .fn()
              .mockResolvedValueOnce(running)
              .mockRejectedValueOnce(error)
              .mockRejectedValueOnce(error)
              .mockResolvedValue(finished),
          } as unknown as NonNullable<(typeof service)['coreApi']>;
          const outcome = await service['waitForExecutionOutcome'](
            'pod',
            '/tmp/run',
            5000,
            { startedAtMs: null, finishedAtMs: null },
            jest.fn(),
          );
          expect(outcome).toMatchObject({ exitCode: 0, podLost: false });
        },
      );

      it.each(apiErrors)(
        'keeps looking for the pod through %s',
        async (_n, error) => {
          service['coreApi'] = {
            listNamespacedPod: jest
              .fn()
              .mockRejectedValueOnce(error)
              .mockResolvedValue({ items: [{ metadata: { name: 'pod-1' } }] }),
          } as unknown as NonNullable<(typeof service)['coreApi']>;
          await expect(service['waitForExecutionPod']('job')).resolves.toBe(
            'pod-1',
          );
        },
      );

      it('repeats a Secret whose answer was lost and accepts that it already exists', async () => {
        const createNamespacedSecret = jest
          .fn()
          .mockRejectedValueOnce(apiErrors[0][1])
          .mockRejectedValue(
            Object.assign(new Error('already exists'), { code: 409 }),
          );
        service['coreApi'] = {
          createNamespacedSecret,
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        await expect(
          service['createExecutionSecret']('s', {}, 'job', 'uid'),
        ).resolves.toBeUndefined();
        expect(createNamespacedSecret).toHaveBeenCalledTimes(2);
        // A name that is taken at the first call is a real conflict.
        createNamespacedSecret.mockClear();
        await expect(
          service['createExecutionSecret']('s', {}, 'job', 'uid'),
        ).rejects.toThrow('already exists');
        expect(createNamespacedSecret).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['before the script could start', 'createExecutionSecret', false],
        ['after the script could start', 'waitForExecutionPod', true],
      ] as const)(
        'reports a cluster fault, not a failed test, when the API stays away %s',
        async (_n, step, started) => {
          service['ensureKubernetesClients'] = jest
            .fn()
            .mockResolvedValue(undefined);
          service['deleteExecutionJob'] = jest
            .fn()
            .mockResolvedValue(undefined);
          const away = jest.fn().mockRejectedValue(apiErrors[0][1]);
          service['batchApi'] = {
            createNamespacedJob: jest
              .fn()
              .mockResolvedValue({ metadata: { uid: 'uid' } }),
          } as unknown as NonNullable<(typeof service)['batchApi']>;
          service['coreApi'] = {
            createNamespacedSecret:
              step === 'createExecutionSecret'
                ? away
                : jest.fn().mockResolvedValue({}),
            listNamespacedPod: away,
          } as unknown as NonNullable<(typeof service)['coreApi']>;
          const now = jest.spyOn(Date, 'now');
          let clock = 1_800_000_000_000;
          now.mockImplementation(() => clock);
          service['sleep'] = jest
            .fn()
            .mockImplementation(async (ms: number) => {
              clock += ms;
            });
          try {
            const result = await service.executeInContainer(
              null,
              ['node', 't.js'],
              {
                inlineScriptContent: 'x',
                inlineScriptFileName: 't.js',
                timeoutMs: 30_000,
              },
            );
            expect(result).toMatchObject({
              success: false,
              runnerFault: 'cluster',
              started,
              billableMs: 0,
              error: CLUSTER_LOST_ERROR,
            });
          } finally {
            now.mockRestore();
          }
        },
      );
    });

    it('records container start and finish times as billable evidence', async () => {
      const evidence = { startedAtMs: null, finishedAtMs: null } as {
        startedAtMs: number | null;
        finishedAtMs: number | null;
      };
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockResolvedValue({
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: {
                  terminated: {
                    exitCode: 0,
                    startedAt: '2026-10-18T10:00:00.000Z',
                    finishedAt: '2026-10-18T10:00:30.000Z',
                  },
                },
              },
            ],
          },
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        1000,
        evidence,
        jest.fn(),
      );
      expect(computeBillableMs(evidence)).toBe(30_000);
    });

    it('bills zero when the container never started', () => {
      expect(computeBillableMs({ startedAtMs: null, finishedAtMs: null })).toBe(
        0,
      );
      expect(
        computeBillableMs({ startedAtMs: null, finishedAtMs: Date.now() }),
      ).toBe(0);
    });

    it('bills zero for a container whose reported start is the zero time', async () => {
      const evidence = { startedAtMs: null, finishedAtMs: null } as {
        startedAtMs: number | null;
        finishedAtMs: number | null;
      };
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockResolvedValue({
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: {
                  terminated: {
                    exitCode: 128,
                    reason: 'StartError',
                    startedAt: '1970-01-01T00:00:00Z',
                    finishedAt: '1970-01-01T00:00:00Z',
                  },
                },
              },
            ],
          },
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        1000,
        evidence,
        jest.fn(),
      );
      expect(evidence.startedAtMs).toBeNull();
      expect(computeBillableMs(evidence, 1000)).toBe(0);
    });

    it('never bills past the job deadline or a negative span', () => {
      const now = Date.now();
      expect(
        computeBillableMs(
          { startedAtMs: now - 10 * 60_000, finishedAtMs: null },
          60_000,
        ),
      ).toBe(60_000 + 150_000);
      expect(
        computeBillableMs({ startedAtMs: now, finishedAtMs: now - 5_000 }),
      ).toBe(0);
    });

    it('bills a still-running container from its start until now', () => {
      const started = Date.now() - 5_000;
      const billable = computeBillableMs({
        startedAtMs: started,
        finishedAtMs: null,
      });
      expect(billable).toBeGreaterThanOrEqual(5_000);
      expect(billable).toBeLessThan(10_000);
    });

    it('reports OOM termination as failure rather than user cancellation', async () => {
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockResolvedValue({
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: { terminated: { exitCode: 137, reason: 'OOMKilled' } },
              },
            ],
          },
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      const outcome = await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        1000,
        { startedAtMs: null, finishedAtMs: null },
        jest.fn(),
      );
      expect(outcome).toMatchObject({
        exitCode: 137,
        podLost: false,
        message: 'OOMKilled',
      });
    });

    it.each([0, 1])(
      'caps log snapshots with %i overflow bytes',
      async (overflow) => {
        const limit = 10 * 1024 * 1024;
        service['logClient'] = {
          log: jest.fn(async (_namespace, _pod, _container, sink: Writable) => {
            sink.write(Buffer.alloc(limit - 2, 'a'));
            sink.end(Buffer.alloc(2 + overflow, 'b'));
          }),
        } as unknown as NonNullable<(typeof service)['logClient']>;
        const output = await service['fetchPodLogsSnapshot']('pod');
        expect(output).toEqual({
          stdout: 'a'.repeat(limit - 2) + 'bb',
          stdoutTruncated: overflow > 0,
        });
        expect(service['logClient'].log).toHaveBeenCalledWith(
          expect.any(String),
          'pod',
          'execution',
          expect.any(Writable),
          { follow: false, timestamps: false, limitBytes: limit + 64 * 1024 },
        );
      },
    );

    it.each([false, true])(
      'preserves artifact collection and fails if the pod terminates before collection=%s',
      async (earlyTermination) => {
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['createExecutionSecret'] = jest
          .fn()
          .mockResolvedValue(undefined);
        service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
        service['waitForExecutionOutcome'] = jest
          .fn()
          .mockImplementation(
            async (
              _pod,
              _workspace,
              _timeout,
              _evidence,
              collect: () => Promise<void>,
            ) => {
              if (!earlyTermination) await collect();
              return { exitCode: 0, timedOut: false, podLost: false };
            },
          );
        service['startLogStreamWithReconnect'] = jest
          .fn()
          .mockReturnValue(new AbortController());
        service['signalExecutionExit'] = jest.fn().mockResolvedValue(undefined);
        service['extractPodArtifacts'] = jest.fn().mockResolvedValue(undefined);
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        service['fetchPodLogsSnapshot'] = jest
          .fn()
          .mockResolvedValue({ stdout: '' });
        const result = await service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          extractFromContainer: '/tmp/report',
          extractToHost: '/tmp/host-report',
        });
        expect(result.success).toBe(!earlyTermination);
        if (earlyTermination)
          expect(result.error).toContain('before requested artifacts');
        else expect(service['extractPodArtifacts']).toHaveBeenCalledTimes(1);
      },
    );

    it('does not charge artifact extraction against the execution timeout', async () => {
      let now = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      service['coreApi'] = {
        readNamespacedPod: jest
          .fn()
          .mockResolvedValueOnce({
            status: {
              containerStatuses: [
                { name: 'execution', state: { running: {} } },
              ],
            },
          })
          .mockResolvedValue({
            status: {
              containerStatuses: [
                { name: 'execution', state: { terminated: { exitCode: 0 } } },
              ],
            },
          }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(0);
      service['sleep'] = jest.fn().mockResolvedValue(undefined);
      try {
        const outcome = await service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          1000,
          { startedAtMs: null, finishedAtMs: null },
          async () => {
            now = 2000;
          },
        );
        expect(outcome).toMatchObject({ exitCode: 0, timedOut: false });
      } finally {
        clock.mockRestore();
      }
    });

    it.each([
      // [execution start offset ms or null, expected loop end ms]
      [1_000, 6_000], // started: exactly timeoutMs from its own start
      [22_000, 27_000], // slow start past the allowance: still the full timeout
      [null, 25_000], // never started: guard allowance still applies
    ])(
      'bounds the script by its own timeout once it starts (start=%p)',
      async (startOffset, expectedEnd) => {
        const base = Date.UTC(2024, 0, 1);
        let now = base;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        service['coreApi'] = {
          readNamespacedPod: jest.fn().mockImplementation(() => {
            const state =
              startOffset !== null && now - base >= startOffset
                ? { running: { startedAt: new Date(base + startOffset) } }
                : { waiting: {} };
            return Promise.resolve({
              status: { containerStatuses: [{ name: 'execution', state }] },
            });
          }),
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
        service['sleep'] = jest.fn().mockImplementation(() => {
          now += 1_000;
          return Promise.resolve();
        });
        try {
          const outcome = await service['waitForExecutionOutcome'](
            'pod',
            '/tmp/run',
            5_000,
            { startedAtMs: null, finishedAtMs: null },
            jest.fn(),
            20_000,
          );
          expect(outcome.timedOut).toBe(true);
          expect(now - base).toBe(expectedEnd);
        } finally {
          clock.mockRestore();
        }
      },
    );

    it.each([
      ['the last exec failed', [null, undefined], true, true],
      ['an earlier exec failed', [undefined, null], true, false],
      ['the container never started', [undefined, undefined], false, false],
    ])(
      'tells a timeout from a lost connection at the deadline: %s',
      async (_name, [first, last], started, lost) => {
        const base = Date.UTC(2024, 0, 1);
        let now = base;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        service['coreApi'] = {
          readNamespacedPod: jest.fn().mockResolvedValue({
            status: {
              containerStatuses: [
                {
                  name: 'execution',
                  state: started
                    ? { running: { startedAt: new Date(base) } }
                    : { waiting: {} },
                },
              ],
            },
          }),
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        service['readExecutionExitCode'] = jest
          .fn()
          .mockResolvedValueOnce(first)
          .mockResolvedValue(last);
        service['sleep'] = jest.fn().mockImplementation(() => {
          now += 1_000;
          return Promise.resolve();
        });
        try {
          const outcome = service['waitForExecutionOutcome'](
            'pod',
            '/tmp/run',
            5_000,
            { startedAtMs: null, finishedAtMs: null },
            jest.fn(),
          );
          if (lost) await expect(outcome).rejects.toThrow(CLUSTER_LOST_ERROR);
          else await expect(outcome).resolves.toMatchObject({ timedOut: true });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it('bills nothing for the pod read that an outage kept waiting', async () => {
      const base = Date.UTC(2024, 0, 1);
      let now = base;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockImplementation(() => {
          now += 30_000;
          return Promise.reject(new Error('request timed out'));
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      service['sleep'] = jest.fn().mockResolvedValue(undefined);
      const evidence = { startedAtMs: base - 10_000, finishedAtMs: null };
      try {
        await expect(
          service['waitForExecutionOutcome'](
            'pod',
            '/tmp/run',
            600_000,
            evidence,
            jest.fn(),
          ),
        ).rejects.toThrow('request timed out');
        expect(computeBillableMs(evidence)).toBe(10_000);
      } finally {
        clock.mockRestore();
      }
    });

    it.each([
      ['Error', undefined],
      ['OOMKilled', 'OOMKilled'],
      ['StartError', 'Cancellation requested by user'],
    ])(
      'ignores a termination message the script can write (%s)',
      async (reason, message) => {
        service['coreApi'] = {
          readNamespacedPod: jest.fn().mockResolvedValue({
            status: {
              containerStatuses: [
                {
                  name: 'execution',
                  state: {
                    terminated: {
                      exitCode: 1,
                      reason,
                      message: 'Cancellation requested by user',
                    },
                  },
                },
              ],
            },
          }),
        } as unknown as NonNullable<(typeof service)['coreApi']>;
        const outcome = await service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          5_000,
          { startedAtMs: null, finishedAtMs: null },
          jest.fn(),
        );
        expect(outcome.message).toBe(message);
      },
    );

    it('checks for completion once more before reporting a timeout', async () => {
      const base = Date.UTC(2024, 0, 1);
      let now = base;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      let collected = false;
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockImplementation(() =>
          Promise.resolve({
            status: {
              containerStatuses: [
                {
                  name: 'execution',
                  state: collected
                    ? { terminated: { exitCode: 0, startedAt: new Date(base) } }
                    : { running: { startedAt: new Date(base) } },
                },
              ],
            },
          }),
        ),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      // The script finishes between the last in-time poll and the deadline.
      service['readExecutionExitCode'] = jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(now - base >= 5_000 ? 0 : null),
        );
      service['sleep'] = jest.fn().mockImplementation(() => {
        now += 1_000;
        return Promise.resolve();
      });
      try {
        const outcome = await service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          5_000,
          { startedAtMs: null, finishedAtMs: null },
          jest.fn().mockImplementation(() => {
            collected = true;
            return Promise.resolve();
          }),
        );
        expect(outcome).toMatchObject({ exitCode: 0, timedOut: false });
      } finally {
        clock.mockRestore();
      }
    });

    it('keeps the artifact-extraction extension when the start is reported late', async () => {
      const base = Date.UTC(2024, 0, 1);
      let now = base;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      let polls = 0;
      service['coreApi'] = {
        readNamespacedPod: jest.fn().mockImplementation(() => {
          polls += 1;
          // Status lags: still waiting while the marker is already written.
          const state =
            polls === 1
              ? { waiting: {} }
              : polls < 20
                ? { running: { startedAt: new Date(base) } }
                : { terminated: { exitCode: 0, startedAt: new Date(base) } };
          return Promise.resolve({
            status: { containerStatuses: [{ name: 'execution', state }] },
          });
        }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(0);
      service['sleep'] = jest.fn().mockImplementation(() => {
        now += 1_000;
        return Promise.resolve();
      });
      try {
        const outcome = await service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          5_000,
          { startedAtMs: null, finishedAtMs: null },
          jest.fn().mockResolvedValue(undefined),
          20_000,
        );
        expect(outcome).toMatchObject({ exitCode: 0, timedOut: false });
      } finally {
        clock.mockRestore();
      }
    });

    it('uses Kubernetes exit status even when the tenant writes a successful marker', async () => {
      const statuses = [
        { name: 'execution', state: { running: {} } },
        { name: 'execution', state: { terminated: { exitCode: 7 } } },
      ];
      const readPod = jest.fn().mockImplementation(() =>
        Promise.resolve({
          status: { containerStatuses: [statuses.shift()] },
        }),
      );
      service['coreApi'] = {
        readNamespacedPod: readPod,
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(0);
      service['sleep'] = jest.fn().mockResolvedValue(undefined);
      const collectArtifacts = jest.fn().mockResolvedValue(undefined);

      const outcome = await service['waitForExecutionOutcome'](
        'pod',
        '/tmp/supercheck/run-test',
        30000,
        { startedAtMs: null, finishedAtMs: null },
        collectArtifacts,
      );
      expect(outcome.exitCode).toBe(7);
      expect(collectArtifacts).toHaveBeenCalledTimes(1);
      expect(readPod).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])(
      'uses the complete snapshot over replayed logs, retaining the buffer on fetch failure=%s',
      async (snapshotFails) => {
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        service['createExecutionSecret'] = jest
          .fn()
          .mockResolvedValue(undefined);
        service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
        service['waitForExecutionOutcome'] = jest.fn().mockResolvedValue({
          exitCode: 0,
          timedOut: false,
          cancelled: false,
        });
        service['startLogStreamWithReconnect'] = jest.fn(
          (_pod: string, sink: Writable) => {
            sink.write('line\nline\n');
            return new AbortController();
          },
        );
        service['signalExecutionExit'] = jest.fn().mockResolvedValue(undefined);
        service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
        const snapshot = jest.fn().mockResolvedValue({ stdout: 'line\n' });
        service['fetchPodLogsSnapshot'] = snapshot;
        if (snapshotFails)
          snapshot.mockRejectedValue(new Error('snapshot unavailable'));
        const result = await service.executeInContainer(
          null,
          ['node'],
          defaultOptions,
        );
        expect(result.success).toBe(true);
        expect(result.stdout).toBe(snapshotFails ? 'line\nline\n' : 'line\n');
      },
    );

    describe.each([
      ['deleted by shutdown', true, true, false, WORKER_INTERRUPTED_ERROR],
      ['killed by shutdown', true, false, false, WORKER_INTERRUPTED_ERROR],
      ['lost with its node', false, true, false, WORKER_INTERRUPTED_ERROR],
      [
        'deleted as the user cancels',
        false,
        true,
        true,
        'Execution cancelled (exit code 137)',
      ],
    ])(
      'when the pod is %s',
      (_name, deletedByShutdown, podLost, cancelled, error) => {
        it(`reports cancelled=${cancelled}`, async () => {
          service['batchApi'] = {
            createNamespacedJob: jest
              .fn()
              .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
          } as unknown as NonNullable<(typeof service)['batchApi']>;
          service['createExecutionSecret'] = jest
            .fn()
            .mockResolvedValue(undefined);
          service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
          service['waitForExecutionOutcome'] = jest.fn().mockResolvedValue({
            exitCode: 137,
            timedOut: false,
            podLost,
          });
          jest
            .spyOn(service['cancellationService'], 'isCancelled')
            .mockResolvedValue(cancelled);
          service['startLogStreamWithReconnect'] = jest
            .fn()
            .mockReturnValue(new AbortController());
          service['deleteExecutionJob'] = jest
            .fn()
            .mockResolvedValue(undefined);
          service['fetchPodLogsSnapshot'] = jest
            .fn()
            .mockResolvedValue({ stdout: '' });
          if (deletedByShutdown) service['shutdownDeletedRunIds'].add('run-9');

          const result = await service.executeInContainer(null, ['node'], {
            ...defaultOptions,
            runId: 'run-9',
          });

          expect(result.success).toBe(false);
          expect(result.cancelled).toBe(cancelled);
          expect(result.interrupted ?? false).toBe(!cancelled);
          expect(result.error).toBe(error);
          expect(service['shutdownDeletedRunIds'].has('run-9')).toBe(false);
        });
      },
    );

    const runWithLostPod = async (
      options: object,
      onOutcome: (evidence: {
        startedAtMs: number | null;
      }) => object | void = () => {},
    ) => {
      service['batchApi'] = {
        createNamespacedJob: jest
          .fn()
          .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['createExecutionSecret'] = jest.fn().mockResolvedValue(undefined);
      service['waitForExecutionPod'] = jest.fn().mockResolvedValue('pod');
      service['waitForExecutionOutcome'] = jest
        .fn()
        .mockImplementation(async (_pod, _workspace, _timeout, evidence) => ({
          exitCode: 137,
          timedOut: false,
          podLost: true,
          ...onOutcome(evidence),
        }));
      service['confirmPodNeverStarted'] = jest
        .fn()
        .mockResolvedValue({ neverStarted: false });
      service['startLogStreamWithReconnect'] = jest
        .fn()
        .mockReturnValue(new AbortController());
      service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
      service['fetchPodLogsSnapshot'] = jest
        .fn()
        .mockResolvedValue({ stdout: '' });
      return service.executeInContainer(null, ['node'], {
        ...defaultOptions,
        ...options,
      });
    };

    it('does not bill an interruption when the recheck crosses the Job deadline', async () => {
      const start = 1_800_000_000_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        const result = await runWithLostPod(
          { hardDeadlineMs: 20_000 },
          (evidence) => {
            evidence.startedAtMs = start + 1_000;
            now.mockReturnValue(start + 21_000);
            return { endedAtMs: start + 16_000 };
          },
        );
        expect(result).toMatchObject({
          timedOut: false,
          interrupted: true,
          billableMs: 0,
        });
      } finally {
        now.mockRestore();
      }
    });

    it.each<[string, object, boolean, object]>([
      ['gone', {}, true, { timedOut: true }],
      [
        'first missing after cutoff',
        { endedAtMs: 1_800_000_016_000, missingAtMs: 1_800_000_019_200 },
        true,
        { timedOut: true },
      ],
      ['killed', { podLost: false, exitCode: 143 }, true, { timedOut: true }],
      [
        'out of memory',
        { podLost: false, message: 'OOMKilled' },
        true,
        { timedOut: false, error: 'OOMKilled' },
      ],
      ['never started', {}, false, { timedOut: false, interrupted: true }],
    ])(
      'classifies a pod that is %s once its Job deadline passed',
      async (_name, outcome, started, expected) => {
        const now = jest.spyOn(Date, 'now');
        const start = 1_800_000_000_000;
        now.mockReturnValue(start);
        const result = await runWithLostPod(
          { hardDeadlineMs: 20_000 },
          (evidence) => {
            if (started) evidence.startedAtMs = start + 1_000;
            // Kubernetes counts from a start time in whole seconds, so it can be a little early.
            now.mockReturnValue(start + 19_200);
            return outcome;
          },
        );
        now.mockRestore();
        expect(result).toMatchObject({ cancelled: false, ...expected });
        if (started) expect(result.interrupted).toBeUndefined();
      },
    );

    it.each<[string, object, (key: string) => void, object]>([
      [
        'its machine was lost',
        {},
        () => {},
        { interrupted: true, billableMs: 0 },
      ],
      [
        'its machine ran out of memory or disk, which its script can cause',
        { evicted: true },
        () => {},
        { interrupted: true, billableMs: 5_000 },
      ],
      [
        'the worker shutdown stopped it',
        { podLost: false, exitCode: 143 },
        (key) => service['shutdownDeletedRunIds'].add(key),
        { interrupted: true, billableMs: 0 },
      ],
      [
        'it ran out of memory',
        { podLost: false, message: 'OOMKilled' },
        () => {},
        { cancelled: false, billableMs: 5_000 },
      ],
      [
        'it finished just before the worker shutdown',
        { podLost: false, exitCode: 0 },
        (key) => service['shutdownDeletedRunIds'].add(key),
        { success: true, billableMs: 5_000 },
      ],
    ])('bills a started run by why it ended: %s', async (...row) => {
      const [, outcome, before, expected] = row;
      const result = await runWithLostPod({ runId: 'run-11' }, (evidence) => {
        const now = Date.now();
        Object.assign(evidence, {
          startedAtMs: now - 5_000,
          finishedAtMs: now,
        });
        before('run-11');
        return outcome;
      });
      expect(result).toMatchObject({ started: true, ...expected });
    });

    it('bills a run the user cancelled for the time it ran', async () => {
      jest
        .spyOn(service['cancellationService'], 'isCancelled')
        .mockResolvedValue(true);
      const result = await runWithLostPod({ runId: 'run-12' }, (evidence) => {
        const now = Date.now();
        Object.assign(evidence, {
          startedAtMs: now - 5_000,
          finishedAtMs: now,
        });
      });
      expect(result).toMatchObject({ cancelled: true, billableMs: 5_000 });
    });

    it('does not wait for Redis to tell a cancelled run from a lost one', async () => {
      jest
        .spyOn(service['cancellationService'], 'isCancelled')
        .mockReturnValue(new Promise(() => {}));
      service['sleep'] = jest.fn().mockResolvedValue(undefined);
      const result = await runWithLostPod({ runId: 'run-redis-down' });
      expect(result).toMatchObject({ interrupted: true, cancelled: false });
    });

    it('delegates valid executions to the kubernetes backend', async () => {
      const executeInKubernetes = jest
        .spyOn(service as any, 'executeInKubernetes')
        .mockResolvedValue({
          success: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          duration: 10,
          timedOut: false,
        });

      const result = await service.executeInContainer(
        null,
        ['npx', 'playwright', 'test'],
        defaultOptions,
      );

      expect(result.success).toBe(true);
      expect(result.stdout).toBe('ok');
      expect(executeInKubernetes).toHaveBeenCalledWith(
        ['npx', 'playwright', 'test'],
        defaultOptions,
        expect.objectContaining({
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        }),
      );
    });
  });

  describe('shell script building', () => {
    it('uses a hashed workspace when one is not provided', () => {
      const script = service.buildShellScript(
        {
          ...defaultOptions,
          runId: '../tenant-a',
        },
        ['node', '/tmp/test.spec.ts'],
      );

      expect(script).toContain('/tmp/supercheck/run-');
      expect(script).not.toContain('../tenant-a');
      expect(script).toContain('/tmp/supercheck/run-');
    });

    it('base64-encodes the inline script content', () => {
      const script = service.buildShellScript(
        {
          inlineScriptContent: 'console.log("hello world")',
          inlineScriptFileName: 'test.ts',
          _workspace: '/tmp/supercheck/run-123',
        },
        ['node', 'test.ts'],
      );

      expect(script).toContain(
        Buffer.from('console.log("hello world")').toString('base64'),
      );
      expect(script).toContain('/tmp/supercheck/run-123/test.ts');
      expect(script).toContain("'node' '/tmp/supercheck/run-123/test.ts'");
    });

    it('rewrites /tmp paths into the execution workspace', () => {
      const script = service.buildShellScript(
        {
          ...defaultOptions,
          ensureDirectories: ['/tmp/reports', '/tmp/output'],
          _workspace: '/tmp/supercheck/run-456',
        },
        ['playwright', 'test', '/tmp/test.ts'],
      );

      expect(script).toContain("mkdir -p '/tmp/supercheck/run-456/reports'");
      expect(script).toContain("mkdir -p '/tmp/supercheck/run-456/output'");
      expect(script).toContain(
        "'playwright' 'test' '/tmp/supercheck/run-456/test.ts'",
      );
      expect(script).not.toContain("'/tmp/test.ts'");
    });

    it('rewrites embedded /tmp paths in key=value args', () => {
      const script = service.buildShellScript(
        {
          ...defaultOptions,
          _workspace: '/tmp/supercheck/run-456',
        },
        [
          'k6',
          'run',
          '--out',
          'json=/tmp/k6-output/metrics.json',
          '/tmp/test.js',
        ],
      );

      expect(script).toContain(
        "'json=/tmp/supercheck/run-456/k6-output/metrics.json'",
      );
      expect(script).not.toContain("'json=/tmp/k6-output/metrics.json'");
    });

    it('symlinks node_modules into the workspace', () => {
      const script = service.buildShellScript(
        {
          ...defaultOptions,
          _workspace: '/tmp/supercheck/run-789',
        },
        ['node', 'test.ts'],
      );

      expect(script).toContain(
        'ln -s "$PWD/node_modules" \'/tmp/supercheck/run-789/node_modules\'',
      );
    });
  });

  describe('job spec building', () => {
    it('mounts payload/runtime Secrets without exposing secret values in the Job', () => {
      const job = (service as any).buildExecutionJob({
        jobName: 'sc-exec-secure-payload',
        workspace: '/tmp/supercheck/run-123',
        workingDir: '/worker',
        limits: {
          valid: true,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        },
        options: {
          ...defaultOptions,
          env: {
            PUBLIC_SETTING: 'visible',
            SUPERCHECK_SECRETS_B64: 'plaintext-secret-material',
          },
        },
        payloadSecretNames: [
          'sc-exec-secure-payload-payload-0',
          'sc-exec-secure-payload-payload-1',
        ],
        runtimeSecretName: 'sc-exec-secure-payload-runtime',
      });

      const podSpec = job.spec.template.spec;
      const container = podSpec.containers[0];
      const serializedJob = JSON.stringify(job);
      const bootstrapScript = container.command[2] as string;

      expect(podSpec.serviceAccountName).toBe('execution-runner');
      expect(job.spec.template.metadata.annotations).toEqual({
        'supercheck.io/scrape-logs': 'false',
        'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false',
      });
      expect(podSpec.automountServiceAccountToken).toBe(false);
      expect(bootstrapScript).not.toContain('egress');
      expect(podSpec.initContainers).toEqual([
        expect.objectContaining({
          name: 'egress-wait',
          command: [
            'node',
            '-e',
            expect.stringContaining('KUBERNETES_SERVICE_HOST'),
          ],
          // execution-guardrails LimitRange (setup-k3s.sh) requires >= 128Mi per container.
          resources: expect.objectContaining({
            requests: { cpu: '100m', memory: '128Mi' },
          }),
        }),
      ]);
      expect(container.env).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'PUBLIC_SETTING', value: 'visible' }),
        ]),
      );
      expect(container.env).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'SUPERCHECK_SECRETS_B64' }),
        ]),
      );
      expect(podSpec.volumes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'runtime-secrets',
            secret: expect.objectContaining({
              secretName: 'sc-exec-secure-payload-runtime',
            }),
          }),
          expect.objectContaining({
            name: 'payload-0',
            secret: expect.objectContaining({
              secretName: 'sc-exec-secure-payload-payload-0',
            }),
          }),
        ]),
      );
      expect(serializedJob).not.toContain('plaintext-secret-material');
      expect(bootstrapScript).toContain("mkdir -p '/tmp/supercheck/run-123'");
      expect(bootstrapScript.indexOf('mkdir -p')).toBeLessThan(
        bootstrapScript.indexOf('cat '),
      );
    });

    it('uses a unique Kubernetes Job name for each attempt of the same run', () => {
      const runId = '018f0000-0000-7000-8000-000000000001';
      const first = (service as any).buildExecutionJobName(runId);
      const second = (service as any).buildExecutionJobName(runId);

      expect(first).toMatch(/^sc-exec-[a-f0-9]{16}-[a-f0-9]{8}$/);
      expect(second).toMatch(/^sc-exec-[a-f0-9]{16}-[a-f0-9]{8}$/);
      expect(second).not.toBe(first);
    });

    it('does not hardcode node placement by default', () => {
      const job = (service as any).buildExecutionJob({
        jobName: 'sc-exec-test',
        workspace: '/tmp/supercheck/run-123',
        shellScript: "echo 'ok'",
        workingDir: '/worker',
        limits: {
          valid: true,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        },
        options: defaultOptions,
      });

      expect(job.spec?.template.spec?.runtimeClassName).toBe('gvisor');
      expect(job.spec?.template.spec?.nodeSelector).toBeUndefined();
      expect(job.spec?.template.spec?.tolerations).toBeUndefined();
    });

    describe('execution placement config validation', () => {
      const originalEnv = { ...process.env };
      afterEach(() => {
        process.env = { ...originalEnv };
      });

      const build = (config: Record<string, string>) =>
        new ContainerExecutorService(
          {
            get: jest.fn((key: string, defaultValue?: string) => {
              const all: Record<string, string> = {
                WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
                ...config,
              };
              return all[key] ?? defaultValue;
            }),
          } as any,
          {
            isCancelled: jest.fn().mockResolvedValue(false),
            clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
          } as any,
        );

      it.each(['true', '1'])(
        'allows runtime opt-out for self-hosted production (%s)',
        (value) => {
          process.env.NODE_ENV = 'production';
          process.env.SELF_HOSTED = value;
          expect(() =>
            build({ EXECUTION_RUNTIME_CLASS_NAME: 'none' }),
          ).not.toThrow();
        },
      );

      it('only warns about a malformed selector outside cloud production', () => {
        process.env.NODE_ENV = 'test';
        const svc = build({ EXECUTION_NODE_SELECTOR: 'not-a-pair' });
        expect((svc as any).executionNodeSelector).toBeUndefined();
      });

      describe.each([
        ['malformed key=value selector', { EXECUTION_NODE_SELECTOR: 'region' }],
        ['malformed JSON selector', { EXECUTION_NODE_SELECTOR: '{"region":' }],
        [
          'selector with a dropped entry',
          { EXECUTION_NODE_SELECTOR: '{"region":"eu","bad":1}' },
        ],
        [
          'non-array tolerations',
          { EXECUTION_TOLERATIONS_JSON: '{"key":"a"}' },
        ],
        [
          'tolerations with a non-object item',
          { EXECUTION_TOLERATIONS_JSON: '[{"key":"a"}, 5]' },
        ],
      ])('fails startup in cloud production for %s', (_name, config) => {
        it('throws', () => {
          process.env.NODE_ENV = 'production';
          delete process.env.SELF_HOSTED;
          expect(() =>
            build({ EXECUTION_RUNTIME_CLASS_NAME: 'gvisor', ...config }),
          ).toThrow(/Invalid EXECUTION_/);
        });
      });

      it.each(['1', 'TRUE'])(
        'only warns about mismatched placement for self-hosted production (SELF_HOSTED=%p)',
        (value) => {
          process.env.NODE_ENV = 'production';
          process.env.SELF_HOSTED = value;
          const svc = build({
            EXECUTION_RUNTIME_CLASS_NAME: 'gvisor',
            WORKER_LOCATION: 'asia-pacific',
            EXECUTION_NODE_SELECTOR: 'region=us-east',
          });
          expect((svc as any).executionNodeSelector).toEqual({
            region: 'us-east',
          });
        },
      );

      it('rejects a selector region that does not match WORKER_LOCATION in cloud production', () => {
        process.env.NODE_ENV = 'production';
        delete process.env.SELF_HOSTED;
        expect(() =>
          build({
            EXECUTION_RUNTIME_CLASS_NAME: 'gvisor',
            WORKER_LOCATION: 'asia-pacific',
            EXECUTION_NODE_SELECTOR: 'region=us-east',
          }),
        ).toThrow(/does not match WORKER_LOCATION/);
      });

      it('accepts a valid region selector in cloud production', () => {
        process.env.NODE_ENV = 'production';
        delete process.env.SELF_HOSTED;
        const svc = build({
          EXECUTION_RUNTIME_CLASS_NAME: 'gvisor',
          EXECUTION_NODE_SELECTOR: 'region=eu-central',
        });
        expect((svc as any).executionNodeSelector).toEqual({
          region: 'eu-central',
        });
      });
    });

    it('uses configured runtime class, node selector, and tolerations', () => {
      const configuredService = new ContainerExecutorService(
        {
          get: jest.fn((key: string, defaultValue?: string) => {
            const config: Record<string, string> = {
              WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
              EXECUTION_RUNTIME_CLASS_NAME: 'runsc-sandbox',
              EXECUTION_NODE_SELECTOR: 'tier=execution,pool=sandbox',
              EXECUTION_TOLERATIONS_JSON:
                '[{"key":"dedicated","operator":"Equal","value":"sandbox","effect":"NoSchedule"}]',
            };
            return config[key] ?? defaultValue;
          }),
        } as any,
        {
          isCancelled: jest.fn().mockResolvedValue(false),
          clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
        } as any,
      );

      const job = (configuredService as any).buildExecutionJob({
        jobName: 'sc-exec-test',
        workspace: '/tmp/supercheck/run-123',
        shellScript: "echo 'ok'",
        workingDir: '/worker',
        limits: {
          valid: true,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        },
        options: defaultOptions,
      });

      expect(job.spec?.template.spec?.runtimeClassName).toBe('runsc-sandbox');
      expect(job.spec?.template.spec?.nodeSelector).toEqual({
        tier: 'execution',
        pool: 'sandbox',
      });
      expect(job.spec?.template.spec?.tolerations).toEqual([
        {
          key: 'dedicated',
          operator: 'Equal',
          value: 'sandbox',
          effect: 'NoSchedule',
        },
      ]);
    });

    it('keeps completed pods alive only until signalled or grace expires', () => {
      const script = (service as any).buildKubernetesWrapperScript(
        "echo 'done'",
        '/tmp/supercheck/run-123/.supercheck-exit-code',
        '/tmp/supercheck/run-123/.supercheck-exit-now',
      );

      expect(script).toContain('.supercheck-exit-code');
      expect(script).toContain('.supercheck-exit-now');
      expect(script).toContain('DEADLINE=$(( $(date +%s) + 300 ))');
      expect(script).toContain('while [ ! -f');
      expect(script).not.toContain('while true; do sleep 5; done');
    });

    it('wrapper exits with the actual exit code, not 0', () => {
      const script = (service as any).buildKubernetesWrapperScript(
        "echo 'done'",
        '/tmp/supercheck/run-123/.supercheck-exit-code',
        '/tmp/supercheck/run-123/.supercheck-exit-now',
      );

      expect(script).toContain('exit $EXIT_CODE');
      expect(script).toContain("trap 'exit $EXIT_CODE' TERM INT");
      // Must NOT exit 0 unconditionally — that hides real failures when
      // exec-based exit code polling is unavailable.
      expect(script).not.toMatch(/exit 0/);
    });

    it('uses ClusterFirst DNS policy by default', () => {
      const job = (service as any).buildExecutionJob({
        jobName: 'sc-exec-dns-test',
        workspace: '/tmp/supercheck/run-123',
        shellScript: "echo 'ok'",
        workingDir: '/worker',
        limits: {
          valid: true,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        },
        options: defaultOptions,
      });

      expect(job.spec?.template.spec?.dnsPolicy).toBe('ClusterFirst');
      expect(job.spec?.template.spec?.dnsConfig?.options).toEqual([
        { name: 'ndots', value: '1' },
        { name: 'timeout', value: '2' },
        { name: 'attempts', value: '3' },
      ]);
    });

    it('uses dnsPolicy None with custom nameservers when configured', () => {
      const configuredService = new ContainerExecutorService(
        {
          get: jest.fn((key: string, defaultValue?: string) => {
            const config: Record<string, string> = {
              WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
              EXECUTION_DNS_NAMESERVERS: '169.254.20.10,10.43.0.10',
            };
            return config[key] ?? defaultValue;
          }),
        } as any,
        {
          isCancelled: jest.fn().mockResolvedValue(false),
          clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
        } as any,
      );

      const job = (configuredService as any).buildExecutionJob({
        jobName: 'sc-exec-dns-custom',
        workspace: '/tmp/supercheck/run-123',
        shellScript: "echo 'ok'",
        workingDir: '/worker',
        limits: {
          valid: true,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        },
        options: defaultOptions,
      });

      expect(job.spec?.template.spec?.dnsPolicy).toBe('None');
      expect(job.spec?.template.spec?.dnsConfig?.nameservers).toEqual([
        '169.254.20.10',
        '10.43.0.10',
      ]);
      expect(job.spec?.template.spec?.dnsConfig?.options).toEqual([
        { name: 'ndots', value: '1' },
        { name: 'timeout', value: '2' },
        { name: 'attempts', value: '3' },
      ]);
    });

    describe('aborting a run whose reservation was lost', () => {
      const build = (isCancelled = false) => {
        const cancellation = {
          isCancelled: jest.fn().mockResolvedValue(isCancelled),
          clearCancellationSignal: jest.fn(),
        };
        const executor = new ContainerExecutorService(
          {
            get: jest.fn((_key: string, fallback?: string) => fallback),
          } as any,
          cancellation as any,
        );
        (executor as any).deleteExecutionJob = jest
          .fn()
          .mockResolvedValue(undefined);
        return { executor, cancellation };
      };

      afterEach(() => jest.useRealTimers());

      it("stops this process's container without touching the shared cancellation key", async () => {
        jest.useFakeTimers();
        const { executor, cancellation } = build();
        const onCancelled = jest.fn();
        executor.abortRun('run-1');
        const timer = (executor as any).startKubernetesCancellationPoller(
          'run-1',
          'job-1',
          onCancelled,
        );
        await jest.advanceTimersByTimeAsync(1100);
        clearInterval(timer);
        expect(onCancelled).toHaveBeenCalledTimes(1);
        expect((executor as any).deleteExecutionJob).toHaveBeenCalledWith(
          'job-1',
        );
        // The shared per-run key is not used to carry the abort, so a replacement attempt is not cancelled by it.
        expect(cancellation.clearCancellationSignal).not.toHaveBeenCalled();
      });

      it.each([
        ['a lost reservation', true, false, true],
        ['a load test over its limit', false, false, false],
        ['a cancel request', undefined, true, false],
      ])(
        'says whether our own outage stopped the run: %s',
        async (_name, outage, asked, expected) => {
          jest.useFakeTimers();
          const { executor } = build(asked);
          const onCancelled = jest.fn();
          if (!asked) executor.abortRun('run-1', outage);
          const timer = (executor as any).startKubernetesCancellationPoller(
            'run-1',
            'job-1',
            onCancelled,
          );
          await jest.advanceTimersByTimeAsync(1100);
          clearInterval(timer);
          expect(onCancelled).toHaveBeenCalledWith(expected);
        },
      );

      it.each([
        ['an abort', false],
        ['a cancel request', true],
      ])(
        'keeps deleting after %s while the cluster is away',
        async (_, asked) => {
          jest.useFakeTimers();
          const { executor } = build(asked);
          delete (executor as any).deleteExecutionJob;
          (executor as any).ensureKubernetesClients = jest.fn();
          const remove = jest
            .fn()
            .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
            .mockRejectedValueOnce(new Error('HTTP-Code: 503'))
            .mockResolvedValue({});
          (executor as any).batchApi = { deleteNamespacedJob: remove };
          const onCancelled = jest.fn();
          if (!asked) executor.abortRun('run-1');
          const timer = (executor as any).startKubernetesCancellationPoller(
            'run-1',
            'job-1',
            onCancelled,
          );
          await jest.advanceTimersByTimeAsync(10_000);
          clearInterval(timer);
          expect(remove).toHaveBeenCalledTimes(3);
          expect(onCancelled).toHaveBeenCalledTimes(1);
        },
      );

      it('stops a run at once when Redis does not answer', async () => {
        jest.useFakeTimers();
        const { executor, cancellation } = build();
        cancellation.isCancelled.mockReturnValue(new Promise(() => {}));
        const onCancelled = jest.fn();
        executor.abortRun('run-1', true);
        const timer = (executor as any).startKubernetesCancellationPoller(
          'run-1',
          'job-1',
          onCancelled,
        );
        await jest.advanceTimersByTimeAsync(1_000);
        clearInterval(timer);
        expect(onCancelled).toHaveBeenCalledWith(true);
        expect((executor as any).deleteExecutionJob).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['our outage', true, false],
        ['the limit of a load test', false, true],
      ])('keeps the first reason of two: %s', (_name, first, second) => {
        const { executor } = build();
        executor.abortRun('run-1', first);
        executor.abortRun('run-1', second);
        expect((executor as any).consumeAbort('run-1')).toMatchObject({
          ourOutage: first,
        });
      });

      it('is dropped when its attempt has ended', () => {
        const { executor } = build();
        executor.abortRun('run-1', true);
        executor.clearAbort('run-1');
        expect((executor as any).consumeAbort('run-1')).toBeUndefined();
      });

      it('is consumed once, so a later attempt of the same run is not stopped by it', async () => {
        jest.useFakeTimers();
        const { executor } = build();
        executor.abortRun('run-1');
        expect((executor as any).consumeAbort('run-1')).toBeDefined();
        expect((executor as any).consumeAbort('run-1')).toBeUndefined();
      });

      it('lets a stale abort expire instead of hitting a much later attempt', () => {
        const now = jest.spyOn(Date, 'now');
        const { executor } = build();
        now.mockReturnValue(1_000);
        executor.abortRun('run-1');
        now.mockReturnValue(1_000 + 31_000);
        expect((executor as any).consumeAbort('run-1')).toBeUndefined();
        now.mockRestore();
      });
    });

    it('ignores invalid custom DNS nameservers', () => {
      const configuredService = new ContainerExecutorService(
        {
          get: jest.fn((key: string, defaultValue?: string) => {
            const config: Record<string, string> = {
              WORKER_IMAGE: 'ghcr.io/supercheck-io/worker:test',
              EXECUTION_DNS_NAMESERVERS: '169.254.20.10,999.43.0.10',
            };
            return config[key] ?? defaultValue;
          }),
        } as any,
        {
          isCancelled: jest.fn().mockResolvedValue(false),
          clearCancellationSignal: jest.fn().mockResolvedValue(undefined),
        } as any,
      );

      const job = (configuredService as any).buildExecutionJob({
        jobName: 'sc-exec-dns-invalid',
        workspace: '/tmp/supercheck/run-123',
        shellScript: "echo 'ok'",
        workingDir: '/worker',
        limits: {
          valid: true,
          memoryLimitMb: 512,
          cpuLimit: 0.5,
          timeoutMs: 30000,
        },
        options: defaultOptions,
      });

      expect(job.spec?.template.spec?.dnsPolicy).toBe('None');
      expect(job.spec?.template.spec?.dnsConfig?.nameservers).toEqual([
        '169.254.20.10',
      ]);
    });

    it('backs off outcome polling for longer-running executions', () => {
      const nowSpy = jest.spyOn(Date, 'now');

      nowSpy.mockReturnValue(10_000);
      expect(
        (service as any).getExecutionOutcomePollIntervalMs(0, 60_000),
      ).toBe(1_000);

      nowSpy.mockReturnValue(30_000);
      expect(
        (service as any).getExecutionOutcomePollIntervalMs(0, 120_000),
      ).toBe(2_000);

      nowSpy.mockReturnValue(180_000);
      expect(
        (service as any).getExecutionOutcomePollIntervalMs(0, 300_000),
      ).toBe(5_000);

      nowSpy.mockReturnValue(59_900);
      expect(
        (service as any).getExecutionOutcomePollIntervalMs(0, 60_000),
      ).toBe(250);

      nowSpy.mockRestore();
    });
  });

  describe('log collection', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('keeps the first successful stream complete after startup retries', async () => {
      const forward = jest.fn();
      const collector = service['createLogCollector']({
        onStdoutChunk: forward,
      });
      const log = jest
        .fn()
        .mockRejectedValueOnce(new Error('HTTP-Code: 400'))
        .mockImplementationOnce(
          (_namespace, _pod, _container, sink: Writable) => {
            sink.write('first execution line\n');
            return Promise.resolve(new AbortController());
          },
        );
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );
      await jest.advanceTimersByTimeAsync(2_000);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log.mock.calls[1][4]).not.toHaveProperty('sinceSeconds');
      expect(forward).toHaveBeenCalledWith('first execution line\n');
      controller.abort();
    });

    it('keeps a character whole that is cut between two chunks', () => {
      const forward = jest.fn();
      const collector = service['createLogCollector']({
        onStdoutChunk: forward,
      });
      const text = Buffer.from('p\u00e4ssw\u00f6rt \u{1f511}\n');
      for (const byte of text) collector.stream.write(Buffer.from([byte]));
      expect(forward.mock.calls.join('')).toBe(text.toString());
      expect(collector.getOutput().stdout).toBe(text.toString());
    });

    it('waits for the execution container to start before attaching', async () => {
      const log = jest
        .fn()
        .mockImplementation((_namespace, _pod, _container, sink: Writable) => {
          sink.write('after start\n');
          return Promise.resolve(new AbortController());
        });
      const readNamespacedPod = jest
        .fn()
        .mockResolvedValueOnce({
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: { waiting: { reason: 'ContainerCreating' } },
              },
            ],
          },
        })
        .mockResolvedValue({
          status: {
            containerStatuses: [
              { name: 'execution', state: { running: { startedAt: '' } } },
            ],
          },
        });
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
      const collector = service['createLogCollector']({});

      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );

      await jest.advanceTimersByTimeAsync(0);
      expect(readNamespacedPod).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(2_000);
      expect(log).toHaveBeenCalledTimes(1);
      expect(collector.getOutput().stdout).toBe('after start\n');
      controller.abort();
    });

    it('keeps waiting for a slow container start past the reconnect budget until aborted', async () => {
      const log = jest.fn().mockResolvedValue(new AbortController());
      let started = false;
      const readNamespacedPod = jest.fn().mockImplementation(() =>
        Promise.resolve({
          status: {
            containerStatuses: [
              {
                name: 'execution',
                state: started
                  ? { running: { startedAt: '' } }
                  : { waiting: { reason: 'ContainerCreating' } },
              },
            ],
          },
        }),
      );
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
      const collector = service['createLogCollector']({});

      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );

      // 100 polls (~200s) is past the 60-attempt reconnect budget.
      await jest.advanceTimersByTimeAsync(200_000);
      expect(readNamespacedPod.mock.calls.length).toBeGreaterThanOrEqual(90);
      expect(log).not.toHaveBeenCalled();

      started = true;
      await jest.advanceTimersByTimeAsync(2_000);
      expect(log).toHaveBeenCalledTimes(1);
      controller.abort();
    });

    it.each([
      [
        'fails before the container starts',
        () =>
          Promise.resolve({
            status: {
              phase: 'Failed',
              reason: 'Evicted',
              containerStatuses: [],
            },
          }),
      ],
      [
        'has been deleted',
        () => Promise.reject(new Error('HTTP-Code: 404 Message: NotFound')),
      ],
    ])('stops waiting when the pod %s', async (_case, read) => {
      const log = jest.fn();
      const readNamespacedPod = jest.fn().mockImplementation(read);
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
      const collector = service['createLogCollector']({});

      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );

      await jest.advanceTimersByTimeAsync(20_000);
      expect(readNamespacedPod).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
      controller.abort();
    });

    it('stops waiting for the container start when aborted mid-read', async () => {
      const log = jest.fn();
      let resolveRead: (value: unknown) => void = () => {};
      const readNamespacedPod = jest.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRead = resolve;
          }),
      );
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
      const collector = service['createLogCollector']({});

      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(readNamespacedPod).toHaveBeenCalledTimes(1);
      controller.abort();
      resolveRead({
        status: {
          containerStatuses: [
            {
              name: 'execution',
              state: { waiting: { reason: 'ContainerCreating' } },
            },
          ],
        },
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);

      await jest.advanceTimersByTimeAsync(20_000);
      expect(readNamespacedPod).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
    });

    it('attaches to a container that already terminated', async () => {
      const log = jest.fn().mockResolvedValue(new AbortController());
      const readNamespacedPod = jest.fn().mockResolvedValue({
        status: {
          containerStatuses: [
            { name: 'execution', state: { terminated: { exitCode: 1 } } },
          ],
        },
      });
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
      const collector = service['createLogCollector']({});

      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );

      await jest.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalledTimes(1);
      controller.abort();
    });

    it('attaches without waiting when the pod cannot be read', async () => {
      const log = jest.fn().mockResolvedValue(new AbortController());
      const readNamespacedPod = jest
        .fn()
        .mockRejectedValue(new Error('HTTP-Code: 403'));
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
      const collector = service['createLogCollector']({});

      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );

      await jest.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalledTimes(1);
      controller.abort();
    });

    it.each(['close', 'error'])(
      'reconnects on response %s without ending the collector',
      async (event) => {
        const collector = service['createLogCollector']({});
        const sources: PassThrough[] = [];
        const requests: AbortController[] = [];
        const log = jest
          .fn()
          .mockImplementation(
            (_namespace, _pod, _container, sink: Writable) => {
              const source = new PassThrough();
              const request = new AbortController();
              sources.push(source);
              requests.push(request);
              source.pipe(sink);
              return Promise.resolve(request);
            },
          );
        service['logClient'] = { log } as unknown as NonNullable<
          (typeof service)['logClient']
        >;
        const controller = service['startLogStreamWithReconnect'](
          'pod',
          collector.stream,
          'job',
        );
        await jest.advanceTimersByTimeAsync(0);
        sources[0].write('before disconnect\n');
        if (event === 'error')
          sources[0].emit('error', new Error('ECONNRESET'));
        else sources[0].end();
        await jest.advanceTimersByTimeAsync(2_000);
        expect(log).toHaveBeenCalledTimes(2);
        expect(collector.stream.writableEnded).toBe(false);
        expect(requests[0].signal.aborted).toBe(true);
        expect(log.mock.calls[1][4]).toMatchObject({ sinceSeconds: 5 });
        sources[1].write('after reconnect\n');
        expect(collector.getOutput().stdout).toBe(
          'before disconnect\nafter reconnect\n',
        );
        controller.abort();
      },
    );

    it('aborts a request that becomes ready after execution cleanup', async () => {
      const collector = service['createLogCollector']({});
      let ready!: (request: AbortController) => void;
      const log = jest.fn().mockReturnValue(
        new Promise<AbortController>((resolve) => {
          ready = resolve;
        }),
      );
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );
      controller.abort();
      const request = new AbortController();
      ready(request);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(request.signal.aborted).toBe(true);
      expect(log).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('cancels a pending reconnect when execution cleanup aborts', async () => {
      const collector = service['createLogCollector']({});
      const log = jest.fn().mockRejectedValue(new Error('HTTP-Code: 400'));
      service['logClient'] = { log } as unknown as NonNullable<
        (typeof service)['logClient']
      >;
      const controller = service['startLogStreamWithReconnect'](
        'pod',
        collector.stream,
        'job',
      );
      await jest.advanceTimersByTimeAsync(0);
      controller.abort();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(log).toHaveBeenCalledTimes(1);
    });

    it('suppresses live forwarding during replay windows', async () => {
      const onStdoutChunk = jest.fn();
      const collector = (service as any).createLogCollector({
        onStdoutChunk,
      });

      collector.stream.write('line-1\n');
      collector.stream.suppressLiveForwarding();
      collector.stream.write('line-2\n');
      collector.stream.resumeLiveForwarding();
      collector.stream.write('line-3\n');

      expect(onStdoutChunk).toHaveBeenCalledTimes(2);
      expect(onStdoutChunk).toHaveBeenNthCalledWith(1, 'line-1\n');
      expect(onStdoutChunk).toHaveBeenNthCalledWith(2, 'line-3\n');
      expect(collector.getOutput().stdout).toBe('line-1\nline-2\nline-3\n');
    });
  });

  describe('cluster and run-output faults', () => {
    const openSocket = () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        close: jest.fn(() => {
          socket.readyState = 3;
          socket.emit('close');
        }),
      });
      return socket;
    };
    const podState = (state: object) => ({
      status: { containerStatuses: [{ name: 'execution', state }] },
    });
    const finishedPod = (exitCode: number) =>
      podState({ terminated: { exitCode, startedAt: new Date() } });
    const readOutcome = (timeoutMs = 60_000) =>
      service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        timeoutMs,
        { startedAtMs: null, finishedAtMs: null },
        jest.fn().mockResolvedValue(undefined),
      );
    const usePodReads = (readNamespacedPod: jest.Mock) => {
      service['coreApi'] = { readNamespacedPod } as unknown as NonNullable<
        (typeof service)['coreApi']
      >;
    };

    afterEach(() => jest.useRealTimers());

    describe('an oversized artifact archive', () => {
      const limit = 10;
      const statics = ContainerExecutorService as unknown as {
        MAX_ARTIFACT_ARCHIVE_BYTES: number;
      };
      const original = statics.MAX_ARTIFACT_ARCHIVE_BYTES;
      beforeEach(() => (statics.MAX_ARTIFACT_ARCHIVE_BYTES = limit));
      afterEach(() => (statics.MAX_ARTIFACT_ARCHIVE_BYTES = original));

      it.each([
        ['before the socket is handed over', true],
        ['after the socket is handed over', false],
      ])(
        'fails only that run, without a stream error, when it overflows %s',
        async (_when, early) => {
          const socket = openSocket();
          const streamErrors = jest.fn();
          service['execClient'] = {
            exec: jest.fn(
              async (_ns, _pod, _container, _command, stdout: Writable) => {
                // The Kubernetes client adds no listener: an error here would end the worker process.
                stdout.on('error', streamErrors);
                const send = () => {
                  stdout.write(Buffer.alloc(limit));
                  stdout.write(Buffer.alloc(1));
                  stdout.write(Buffer.alloc(limit));
                };
                if (early) send();
                else setImmediate(send);
                return socket;
              },
            ),
          } as unknown as NonNullable<(typeof service)['execClient']>;

          await expect(
            service['capturePodTarStream']('pod', '/tmp/supercheck/run/report'),
          ).rejects.toThrow(EXECUTION_OUTPUT_TOO_LARGE_ERROR);
          expect(socket.close).toHaveBeenCalled();
          expect(streamErrors).not.toHaveBeenCalled();
        },
      );

      it('returns an archive of exactly the limit', async () => {
        const socket = openSocket();
        service['execClient'] = {
          exec: jest.fn(
            async (
              _ns,
              _pod,
              _container,
              _command,
              stdout: Writable,
              _stderr,
              _stdin,
              _tty,
              onExit: (status: unknown) => void,
            ) => {
              stdout.write(Buffer.alloc(limit));
              setImmediate(() => {
                onExit({ status: 'Success' });
                socket.close();
              });
              return socket;
            },
          ),
        } as unknown as NonNullable<(typeof service)['execClient']>;
        await expect(
          service['capturePodTarStream']('pod', '/tmp/supercheck/run/report'),
        ).resolves.toHaveLength(limit);
      });
    });

    it('reads only the start of the exit-code file, which the test can write to', async () => {
      const execInPod = jest.fn().mockResolvedValue('0');
      service['execInPod'] = execInPod;
      await expect(
        service['readExecutionExitCode']('pod', '/tmp/run/exit'),
      ).resolves.toBe(0);
      expect(execInPod.mock.calls[0][1][2]).toContain('head -c 16');
    });

    it('gives up on an exec connection that never opens, and closes it if it opens later', async () => {
      jest.useFakeTimers();
      let open: (socket: unknown) => void = () => undefined;
      service['execClient'] = {
        exec: jest.fn(() => new Promise((resolve) => (open = resolve))),
      } as unknown as NonNullable<(typeof service)['execClient']>;
      const read = service['readExecutionExitCode']('pod', '/tmp/run/exit');
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(read).resolves.toBeUndefined();
      const socket = openSocket();
      open(socket);
      await jest.advanceTimersByTimeAsync(0);
      expect(socket.close).toHaveBeenCalled();
    });

    it.each([
      ['the connection drops mid-stream', false],
      ['the request never answers', true],
    ])('stops waiting for the final logs when %s', async (_name, stuck) => {
      jest.useFakeTimers();
      const controller = new AbortController();
      let answer: (value: AbortController) => void = () => undefined;
      service['logClient'] = {
        // The sink is never ended: the client does not pass a dropped connection on.
        log: jest.fn(() =>
          stuck
            ? new Promise((resolve) => (answer = resolve))
            : Promise.resolve(controller),
        ),
      } as unknown as NonNullable<(typeof service)['logClient']>;
      const logs = service['fetchPodLogsSnapshot']('pod');
      const failure = expect(logs).rejects.toThrow('timed out');
      await jest.advanceTimersByTimeAsync(30_000);
      await failure;
      answer(controller);
      await jest.advanceTimersByTimeAsync(0);
      expect(controller.signal.aborted).toBe(true);
    });

    it('keeps the result of a test that ran through a short API outage', async () => {
      jest.useFakeTimers();
      const readNamespacedPod = jest
        .fn()
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockRejectedValueOnce(
          // The pod name holds "404": only the status code says a pod is gone.
          Object.assign(new Error('HTTP-Code: 500 pod sc-exec-404 not found'), {
            code: 500,
          }),
        )
        .mockResolvedValue(finishedPod(0));
      usePodReads(readNamespacedPod);
      const outcome = readOutcome();
      await jest.advanceTimersByTimeAsync(10_000);
      await expect(outcome).resolves.toMatchObject({
        exitCode: 0,
        podLost: false,
      });
      expect(readNamespacedPod).toHaveBeenCalledTimes(3);
    });

    it('does not bill the outage that a finished test had to wait for', async () => {
      jest.useFakeTimers();
      const base = Date.now();
      const evidence = { startedAtMs: base - 5_000, finishedAtMs: null };
      usePodReads(
        jest.fn(async () => {
          if (Date.now() < base + 20_000) throw new Error('ECONNREFUSED');
          return podState({
            terminated: {
              exitCode: 0,
              startedAt: new Date(base - 5_000),
              finishedAt: new Date(),
            },
          });
        }),
      );
      const outcome = service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        60_000,
        evidence,
        jest.fn().mockResolvedValue(undefined),
      );
      await jest.advanceTimersByTimeAsync(25_000);
      await expect(outcome).resolves.toMatchObject({ exitCode: 0 });
      expect(computeBillableMs(evidence, 60_000)).toBe(5_000);
    });

    // Seconds from the start of the wait. The API is away from `away[0]` to `away[1]`.
    it.each([
      ['began before the container did', [0, 60], [50, 75], 15],
      ['was still on when the container crashed', [20, 100], [10, 30], 10],
      ['lay inside the run', [20, 40], [10, 70], 40],
    ])(
      'takes only the time the container ran off the bill when the outage %s',
      async (_when, away, ran, billed) => {
        jest.useFakeTimers();
        const base = Date.now();
        const at = (seconds: number) => new Date(base + seconds * 1000);
        const evidence = { startedAtMs: null, finishedAtMs: null };
        service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
        usePodReads(
          jest.fn(async () => {
            const now = (Date.now() - base) / 1000;
            if (now >= away[0] && now < away[1])
              throw new Error('ECONNREFUSED');
            if (now < ran[0]) return podState({ waiting: {} });
            if (now < ran[1])
              return podState({ running: { startedAt: at(ran[0]) } });
            return podState({
              terminated: {
                exitCode: 1,
                startedAt: at(ran[0]),
                finishedAt: at(ran[1]),
              },
            });
          }),
        );
        const outcome = service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          300_000,
          evidence,
          jest.fn().mockResolvedValue(undefined),
        );
        await jest.advanceTimersByTimeAsync(120_000);
        await outcome;
        // An outage is noticed, and seen to end, at the next poll.
        const seconds = computeBillableMs(evidence, 300_000) / 1000;
        expect(Math.abs(seconds - billed)).toBeLessThanOrEqual(3);
      },
    );

    it('does not bill the wait when the pod is gone once the API is back', async () => {
      jest.useFakeTimers();
      const base = Date.now();
      const evidence = { startedAtMs: null, finishedAtMs: null };
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
      usePodReads(
        jest.fn(async () => {
          const now = Date.now() - base;
          if (now < 10_000)
            return podState({ running: { startedAt: new Date(base) } });
          if (now < 100_000) throw new Error('ECONNREFUSED');
          throw Object.assign(new Error('not found'), { code: 404 });
        }),
      );
      const outcome = service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        600_000,
        evidence,
        jest.fn().mockResolvedValue(undefined),
      );
      await jest.advanceTimersByTimeAsync(120_000);
      await expect(outcome).resolves.toMatchObject({ podLost: true });
      expect(computeBillableMs(evidence, 600_000)).toBeLessThan(15_000);
    });

    it.each([
      ['copying the report', 15_000, 0],
      ['telling the pod to exit', 0, 15_000],
      ['both, one after the other', 9_000, 9_000],
    ])(
      'does not bill a finished test for an outage while %s',
      async (_what, copyAway, signalAway) => {
        jest.useFakeTimers();
        const base = Date.now();
        const evidence = { startedAtMs: null, finishedAtMs: null };
        let exitedAt = 0;
        const backAt = base + copyAway + signalAway;
        // The API goes away when the script is done, for every call.
        let finished = false;
        usePodReads(
          jest.fn(async () => {
            if (finished && Date.now() < backAt)
              throw new Error('ECONNREFUSED');
            const startedAt = new Date(base - 60_000);
            return podState(
              exitedAt
                ? {
                    terminated: {
                      exitCode: 0,
                      startedAt,
                      finishedAt: new Date(exitedAt),
                    },
                  }
                : { running: { startedAt } },
            );
          }),
        );
        service['readExecutionExitCode'] = jest.fn(async () => {
          finished = true;
          return 0;
        });
        service['capturePodTarStream'] = jest.fn(async () => {
          if (Date.now() < base + copyAway) throw new Error('ECONNREFUSED');
          return Buffer.alloc(0);
        });
        service['signalExecutionExit'] = jest.fn(async () => {
          if (Date.now() < backAt) throw new Error('ECONNREFUSED');
          exitedAt = Date.now();
        });
        const outcome = service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          300_000,
          evidence,
          () =>
            service['extractPodArtifacts'](
              'pod',
              '/tmp/run/report',
              '/tmp/none',
              '/tmp/run',
              evidence,
            ),
        );
        await jest.advanceTimersByTimeAsync(60_000);
        await expect(outcome).resolves.toMatchObject({ exitCode: 0 });
        expect(computeBillableMs(evidence, 300_000)).toBe(60_000);
      },
    );

    it('does not bill the retries of a report copy that never works', async () => {
      jest.useFakeTimers();
      const evidence = { startedAtMs: Date.now() - 60_000, finishedAtMs: null };
      usePodReads(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));
      service['capturePodTarStream'] = jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED'));
      const failure = expect(
        service['extractPodArtifacts'](
          'pod',
          '/tmp/run/report',
          '/tmp/none',
          '/tmp/run',
          evidence,
        ),
      ).rejects.toThrow('ECONNREFUSED');
      await jest.advanceTimersByTimeAsync(130_000);
      await failure;
      expect(computeBillableMs(evidence, 300_000)).toBe(60_000);
      // Without this the run is billed when the API is back by the time the run is given up.
      expect(evidence).toMatchObject({ apiFailedAtMs: expect.any(Number) });
    });

    it('bills again once the pod can be read, while the exit signal still fails', async () => {
      jest.useFakeTimers();
      const base = Date.now();
      const evidence = { startedAtMs: base, finishedAtMs: null };
      let finished = false;
      usePodReads(
        jest.fn(async () => {
          if (finished && Date.now() < base + 10_000)
            throw new Error('ECONNREFUSED');
          return podState({ running: { startedAt: new Date(base) } });
        }),
      );
      service['readExecutionExitCode'] = jest.fn(async () => {
        finished = true;
        return 0;
      });
      service['signalExecutionExit'] = jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED'));
      const ended = service['waitForExecutionOutcome'](
        'pod',
        '/tmp/run',
        60_000,
        evidence,
        jest.fn().mockResolvedValue(undefined),
      ).then(
        () => Date.now(),
        () => Date.now(),
      );
      await jest.advanceTimersByTimeAsync(400_000);
      const endedAt = await ended;
      expect(endedAt - base).toBeGreaterThan(60_000);
      const unbilled =
        endedAt -
        base -
        computeBillableMs({ ...evidence, finishedAtMs: endedAt });
      expect(unbilled).toBeGreaterThanOrEqual(10_000);
      expect(unbilled).toBeLessThan(20_000);
    });

    it.each(['the report copy', 'the exit signal'])(
      'bills the whole run when a script stalls %s, since its pod can still be read',
      async (stalled) => {
        jest.useFakeTimers();
        const base = Date.now();
        const evidence = { startedAtMs: null, finishedAtMs: null };
        usePodReads(
          jest
            .fn()
            .mockResolvedValue(
              podState({ running: { startedAt: new Date(base) } }),
            ),
        );
        const stall = () =>
          new Promise<never>((_resolve, reject) =>
            setTimeout(
              () =>
                reject(
                  Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
                ),
              30_000,
            ),
          );
        // A script can write the completion marker itself, and stop the commands that follow it.
        service['readExecutionExitCode'] = jest.fn().mockResolvedValue(0);
        service['capturePodTarStream'] = jest.fn(
          stalled === 'the report copy' ? stall : async () => Buffer.alloc(0),
        );
        service['signalExecutionExit'] = jest.fn(stall);
        const failure = service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          120_000,
          evidence,
          () =>
            service['extractPodArtifacts'](
              'pod',
              '/tmp/run/report',
              '/tmp/none',
              '/tmp/run',
              evidence,
            ),
        ).catch(() => Date.now());
        await jest.advanceTimersByTimeAsync(400_000);
        const endedAt = (await failure) as number;
        expect(endedAt - base).toBeGreaterThan(60_000);
        expect(computeBillableMs({ ...evidence, finishedAtMs: endedAt })).toBe(
          endedAt - base,
        );
      },
    );

    it('takes overlapping outages off the bill once', () => {
      const base = Date.now();
      expect(
        computeBillableMs({
          startedAtMs: base,
          finishedAtMs: base + 100_000,
          outages: [
            [base + 30_000, base + 60_000],
            [base + 20_000, base + 50_000],
            [base + 90_000, Infinity],
          ],
        }),
      ).toBe(50_000);
    });

    it('reads the real result when the API is away at the deadline', async () => {
      jest.useFakeTimers();
      const backAt = Date.now() + 30_000;
      usePodReads(
        jest.fn(async () => {
          if (Date.now() < backAt) throw new Error('connect ECONNREFUSED');
          return finishedPod(1);
        }),
      );
      const outcome = readOutcome(5_000);
      await jest.advanceTimersByTimeAsync(40_000);
      await expect(outcome).resolves.toMatchObject({
        exitCode: 1,
        timedOut: false,
      });
    });

    it('reports a long outage as the outage, never as a timeout of the test', async () => {
      jest.useFakeTimers();
      usePodReads(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));
      const failure = expect(readOutcome(5_000)).rejects.toThrow(
        'ECONNREFUSED',
      );
      await jest.advanceTimersByTimeAsync(130_000);
      await failure;
    });

    it('counts only an unbroken outage against the limit', async () => {
      jest.useFakeTimers();
      const startedAt = Date.now();
      const running = podState({ running: { startedAt: new Date() } });
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
      usePodReads(
        jest.fn(async () => {
          const elapsed = Date.now() - startedAt;
          if (elapsed > 200_000) return finishedPod(0);
          // One good read halfway through two outages of 95 seconds each.
          if (elapsed > 95_000 && elapsed < 105_000) return running;
          throw new Error('ECONNREFUSED');
        }),
      );
      const outcome = readOutcome(600_000);
      await jest.advanceTimersByTimeAsync(210_000);
      await expect(outcome).resolves.toMatchObject({ exitCode: 0 });
    });

    it('waits through failed pod lists and reports the last one when they never recover', async () => {
      jest.useFakeTimers();
      const pod = { metadata: { name: 'pod-1' } };
      const list = jest
        .fn()
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockResolvedValue({ items: [pod] });
      service['coreApi'] = {
        listNamespacedPod: list,
        listNamespacedEvent: jest.fn().mockResolvedValue({ items: [] }),
      } as unknown as NonNullable<(typeof service)['coreApi']>;
      const found = service['waitForExecutionPod']('job');
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(found).resolves.toBe('pod-1');

      list.mockReset().mockRejectedValue(new Error('api away'));
      const failure = expect(
        service['waitForExecutionPod']('job'),
      ).rejects.toThrow('api away');
      await jest.advanceTimersByTimeAsync(121_000);
      await failure;
    });

    it('gives every Kubernetes API request a time limit', async () => {
      const original = process.env.KUBECONFIG;
      delete process.env.KUBECONFIG;
      service['kubeConfig'] = null;
      (
        service['ensureKubernetesClients'] as unknown as jest.SpyInstance
      ).mockRestore();
      class Client {
        constructor(readonly configuration: unknown) {}
      }
      service['k8sModule'] = {
        KubeConfig: class {
          loadFromDefault = jest.fn();
          getCurrentCluster = () => ({ server: 'https://cluster.test' });
        },
        ServerConfiguration: class {
          constructor(readonly url: string) {}
        },
        createConfiguration: (configuration: object) => configuration,
        BatchV1Api: Client,
        CoreV1Api: Client,
        Log: Client,
        Exec: Client,
      } as never;
      const timeout = jest.spyOn(AbortSignal, 'timeout');
      try {
        await service['ensureKubernetesClients']();
        for (const client of [service['batchApi'], service['coreApi']]) {
          const { configuration } = client as unknown as {
            configuration: {
              baseServer: { url: string };
              authMethods: { default: unknown };
              promiseMiddleware: {
                pre: (context: object) => Promise<object>;
                post: (context: object) => Promise<object>;
              }[];
            };
          };
          expect(configuration.baseServer.url).toBe('https://cluster.test');
          expect(configuration.authMethods.default).toBe(service['kubeConfig']);
          const setSignal = jest.fn();
          const context = { setSignal };
          const [limit] = configuration.promiseMiddleware;
          await expect(limit.pre(context)).resolves.toBe(context);
          await expect(limit.post(context)).resolves.toBe(context);
          expect(setSignal).toHaveBeenCalledWith(expect.any(AbortSignal));
        }
        expect(timeout).toHaveBeenCalledWith(30_000);
      } finally {
        timeout.mockRestore();
        if (original !== undefined) process.env.KUBECONFIG = original;
      }
    });

    it('re-queues a run whose Job request got no answer in time', async () => {
      service['batchApi'] = {
        createNamespacedJob: jest.fn().mockRejectedValue(
          Object.assign(new Error('The user aborted a request.'), {
            name: 'AbortError',
          }),
        ),
      } as unknown as NonNullable<(typeof service)['batchApi']>;
      service['deleteExecutionJob'] = jest.fn().mockResolvedValue(undefined);
      await expect(
        service.executeInContainer(null, ['node'], defaultOptions),
      ).resolves.toMatchObject({ clusterUnavailable: true, started: false });
    });

    describe('what a failed run says about the test', () => {
      const run = async (stubs: Record<string, unknown>, options = {}) => {
        service['batchApi'] = {
          createNamespacedJob: jest
            .fn()
            .mockResolvedValue({ metadata: { uid: 'job-uid' } }),
        } as unknown as NonNullable<(typeof service)['batchApi']>;
        Object.assign(service, {
          createExecutionSecret: jest.fn().mockResolvedValue(undefined),
          waitForExecutionPod: jest.fn().mockResolvedValue('pod'),
          startLogStreamWithReconnect: jest
            .fn()
            .mockReturnValue(new AbortController()),
          fetchPodLogsSnapshot: jest.fn().mockResolvedValue(''),
          deleteExecutionJob: jest.fn().mockResolvedValue(undefined),
          confirmPodNeverStarted: jest
            .fn()
            .mockResolvedValue({ neverStarted: false }),
          sleep: jest.fn().mockResolvedValue(undefined),
          ...stubs,
        });
        return service.executeInContainer(null, ['node'], {
          ...defaultOptions,
          ...options,
        });
      };
      const outcome = (result: object, startedAtMs: number | null = null) => ({
        waitForExecutionOutcome: jest.fn(
          async (_pod, _workspace, _timeout, evidence) => {
            evidence.startedAtMs = startedAtMs;
            return { exitCode: 1, timedOut: false, podLost: false, ...result };
          },
        ),
      });

      it.each<[string, Record<string, unknown>, string | undefined]>([
        [
          'the pod never appeared',
          {
            waitForExecutionPod: jest
              .fn()
              .mockRejectedValue(new Error('did not appear within 120s')),
          },
          'cluster',
        ],
        [
          'the API stayed away during the run',
          {
            waitForExecutionOutcome: jest
              .fn()
              .mockRejectedValue(new Error('ECONNREFUSED')),
          },
          'cluster',
        ],
        [
          'the network isolation guard refused to start it',
          outcome({ exitCode: 78 }),
          'cluster',
        ],
        [
          'the container never started in time',
          outcome({ exitCode: 124, timedOut: true }),
          'cluster',
        ],
        [
          'the runtime could not start the container',
          outcome({ exitCode: 128, message: 'StartError' }),
          'cluster',
        ],
        [
          'the quota held the pod and its start cannot be ruled out',
          {
            waitForExecutionPod: jest
              .fn()
              .mockRejectedValue(
                Object.assign(new Error('exceeded quota'), { code: 403 }),
              ),
            confirmNoExecutionPod: jest.fn().mockResolvedValue(false),
          },
          'cluster',
        ],
        [
          'its output was too large',
          {
            waitForExecutionOutcome: jest
              .fn()
              .mockRejectedValue(
                new ExecutionOutputError(EXECUTION_OUTPUT_TOO_LARGE_ERROR),
              ),
          },
          'output',
        ],
        ['the test failed', outcome({}, Date.now()), undefined],
        [
          'the test ran out of time',
          outcome({ exitCode: 124, timedOut: true }, Date.now()),
          undefined,
        ],
      ])('when %s', async (_name, stubs, runnerFault) => {
        const result = await run(stubs);
        expect(result.success).toBe(false);
        expect(result.runnerFault).toBe(runnerFault);
      });

      // The script shares its container with our commands and can break those, so only an
      // unreadable Kubernetes API proves that the fault is ours.
      describe('whether a run that broke off is billed', () => {
        const refused = () =>
          Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          });
        const after = async (
          read: () => Promise<unknown>,
          failure: Error,
          evidence: object = { startedAtMs: Date.now() - 5_000 },
        ) => {
          usePodReads(jest.fn(read));
          return run({
            waitForExecutionOutcome: jest.fn(
              async (_pod, _workspace, _timeout, seen) => {
                Object.assign(seen, evidence);
                throw failure;
              },
            ),
          });
        };
        const readable = () => Promise.resolve(podState({ running: {} }));
        const gone = () =>
          Promise.reject(Object.assign(new Error(), { code: 404 }));
        const deleting = () =>
          Promise.resolve({
            ...podState({ running: {} }),
            metadata: { deletionTimestamp: new Date() },
          });
        const withStatus = (
          type: string,
          status: string,
          reason?: string,
          state: object = { running: {} },
        ) => {
          const pod = podState(state);
          return {
            ...pod,
            status: { ...pod.status, conditions: [{ type, status }], reason },
          };
        };
        // Kubernetes marks the pods of a machine that stopped reporting; their container still reads as running.
        const machineSilent = () =>
          Promise.resolve(withStatus('Ready', 'False'));
        const takenAway = () =>
          Promise.resolve(withStatus('DisruptionTarget', 'True'));
        const copyStalled = () =>
          Object.assign(new Error('artifact extraction timed out'), {
            code: 'ETIMEDOUT',
          });

        it.each<[string, () => Promise<unknown>, Error, object | undefined]>([
          [
            'the API is still away after the report copy failed',
            () => Promise.reject(refused()),
            refused(),
            undefined,
          ],
          [
            'the API was away earlier in the run',
            readable,
            new Error(CLUSTER_LOST_ERROR),
            {
              startedAtMs: Date.now() - 5_000,
              apiFailedAtMs: Date.now() - 60_000,
            },
          ],
          [
            'its machine went silent',
            machineSilent,
            new Error(CLUSTER_LOST_ERROR),
            undefined,
          ],
          [
            'its machine shut down during the report copy',
            takenAway,
            copyStalled(),
            undefined,
          ],
          [
            'the pod went with its machine during the report copy',
            gone,
            copyStalled(),
            undefined,
          ],
          [
            'the pod is being deleted during the report copy',
            deleting,
            copyStalled(),
            undefined,
          ],
          [
            'its machine shut down, which Kubernetes shows a moment later',
            jest
              .fn()
              .mockImplementationOnce(() => readable())
              .mockImplementation(() => takenAway()),
            copyStalled(),
            undefined,
          ],
        ])('is free when %s', async (_name, read, failure, evidence) => {
          await expect(after(read, failure, evidence)).resolves.toMatchObject({
            runnerFault: 'cluster',
            started: true,
            billableMs: 0,
          });
        });

        it.each<[string, () => Promise<unknown>, Error]>([
          ['froze the report copy', readable, copyStalled()],
          [
            'ended the container before the report was copied',
            () =>
              Promise.resolve(
                withStatus('Ready', 'False', undefined, {
                  terminated: { exitCode: 0 },
                }),
              ),
            new Error('Execution pod terminated before requested artifacts'),
          ],
          ['blocked every command', readable, new Error(CLUSTER_LOST_ERROR)],
          [
            'filled the disk of the machine',
            () =>
              Promise.resolve(
                withStatus('DisruptionTarget', 'True', 'Evicted'),
              ),
            copyStalled(),
          ],
          [
            'used more disk than it may',
            () => Promise.resolve(withStatus('Ready', 'False', 'Evicted')),
            copyStalled(),
          ],
        ])(
          'is billed when the script may have %s',
          async (_name, read, failure) => {
            const result = await after(read, failure);
            expect(result.runnerFault).toBe('cluster');
            expect(result.billableMs).toBeGreaterThan(0);
          },
        );

        it('is billed when Kubernetes only failed long before the fault', async () => {
          const result = await after(readable, copyStalled(), {
            startedAtMs: Date.now() - 600_000,
            apiFailedAtMs: Date.now() - 121_000,
          });
          expect(result.billableMs).toBeGreaterThan(0);
        });

        it.each([
          ['one slow answer is no outage', 1, false],
          ['no answer twice is an outage', 2, true],
        ])('%s', async (_name, slow, free) => {
          let reads = 0;
          const result = await after(
            () =>
              ++reads <= slow
                ? Promise.reject(new Error('Kubernetes request timed out'))
                : readable(),
            copyStalled(),
          );
          expect(result.billableMs === 0).toBe(free);
          expect(reads).toBe(free ? 2 : 3);
        });

        // Kubernetes counts from a start time in whole seconds, so it can end the Job a little early.
        it.each<[string, () => Promise<unknown>, number, boolean]>([
          ['a script held the report copy, pod gone', gone, 19_200, false],
          [
            'a script held the report copy, pod ending',
            deleting,
            19_200,
            false,
          ],
          ['its machine went silent', machineSilent, 3_600_000, true],
        ])(
          'is judged by its cause after its Job ended: %s',
          async (_name, read, afterMs, free) => {
            const now = Date.now();
            const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
            try {
              usePodReads(jest.fn(read));
              const result = await run(
                {
                  waitForExecutionOutcome: jest.fn(
                    (_pod, _workspace, _timeout, seen) => {
                      Object.assign(seen, { startedAtMs: now });
                      clock.mockReturnValue(now + afterMs);
                      return Promise.reject(copyStalled());
                    },
                  ),
                },
                { hardDeadlineMs: 20_000 },
              );
              expect(result.runnerFault).toBe('cluster');
              expect(result.billableMs === 0).toBe(free);
            } finally {
              clock.mockRestore();
            }
          },
        );

        it('reports an interruption when the worker shuts down while it asks', async () => {
          const result = await after(() => {
            for (const key of service['runningJobs'].keys())
              service['shutdownDeletedRunIds'].add(key);
            return deleting();
          }, copyStalled());
          expect(result).toMatchObject({
            interrupted: true,
            billableMs: 0,
            error: WORKER_INTERRUPTED_ERROR,
          });
          expect(result).not.toHaveProperty('runnerFault');
        });

        it('does not ask Kubernetes about a run the user cancelled, which is billed', async () => {
          const read = jest.fn(() => Promise.reject(refused()));
          usePodReads(read);
          let cancel!: () => void;
          const result = await run(
            {
              startKubernetesCancellationPoller: jest.fn(
                (_runId, _jobName, onCancelled) => {
                  cancel = onCancelled;
                },
              ),
              waitForExecutionOutcome: jest.fn(
                (_pod, _workspace, _timeout, seen) => {
                  Object.assign(seen, { startedAtMs: Date.now() - 5_000 });
                  cancel();
                  return Promise.reject(copyStalled());
                },
              ),
            },
            { runId: 'run-cancelled' },
          );
          expect(result.cancelled).toBe(true);
          expect(result.billableMs).toBeGreaterThanOrEqual(5_000);
          expect(read).not.toHaveBeenCalled();
        });

        it('is billed when the user cancels it while we ask Kubernetes', async () => {
          let cancel!: () => void;
          usePodReads(
            jest.fn(() => {
              cancel();
              return gone();
            }),
          );
          const result = await run(
            {
              startKubernetesCancellationPoller: jest.fn(
                (_runId, _jobName, onCancelled) => {
                  cancel = () => onCancelled(false);
                },
              ),
              waitForExecutionOutcome: jest.fn(
                (_pod, _workspace, _timeout, seen) => {
                  Object.assign(seen, { startedAtMs: Date.now() - 5_000 });
                  return Promise.reject(copyStalled());
                },
              ),
            },
            { runId: 'run-cancelled-late' },
          );
          expect(result.cancelled).toBe(true);
          expect(result.billableMs).toBeGreaterThanOrEqual(5_000);
        });

        it('is billed when it had timed out before its reservation was lost', async () => {
          const now = Date.now();
          const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
          let stop!: (ourOutage: boolean) => void;
          try {
            const result = await run(
              {
                startKubernetesCancellationPoller: jest.fn(
                  (_runId, _jobName, onCancelled) => {
                    stop = onCancelled;
                  },
                ),
                ...outcome({ exitCode: 124, timedOut: true }, now - 5_000),
                fetchPodLogsSnapshot: jest.fn(() => {
                  stop(true);
                  return Promise.resolve({ stdout: '' });
                }),
              },
              { runId: 'run-timed-out' },
            );
            expect(result).toMatchObject({ timedOut: true, billableMs: 5_000 });
          } finally {
            clock.mockRestore();
          }
        });

        const copyFailed = {
          waitForExecutionOutcome: jest.fn(
            (_pod, _workspace, _timeout, seen) => {
              Object.assign(seen, { startedAtMs: Date.now() - 5_000 });
              return Promise.reject(copyStalled());
            },
          ),
        };
        const containerEnded = () =>
          outcome({ exitCode: 137 }, Date.now() - 5_000);
        it.each([
          ['its container then ended', containerEnded, false, true],
          ['Redis does not answer', containerEnded, undefined, true],
          ['the user had cancelled it too', containerEnded, true, false],
          ['the report copy then failed', () => copyFailed, false, true],
          [
            'the copy failed and the user had cancelled it too',
            () => copyFailed,
            true,
            false,
          ],
        ])(
          'decides on a run whose reservation was lost: %s',
          async (_name, end, byUser, free) => {
            const now = Date.now();
            const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
            jest
              .spyOn(service['cancellationService'], 'isCancelled')
              .mockImplementation(() => {
                // The wait for the answer is not billed.
                clock.mockReturnValue(now + 3_000);
                return new Promise((resolve) => {
                  // Later than the outcome of the pod.
                  if (byUser !== undefined)
                    setTimeout(() => resolve(byUser), 20);
                });
              });
            try {
              const result = await run(
                {
                  startKubernetesCancellationPoller: jest.fn(
                    (_runId, _jobName, onCancelled) => onCancelled(true),
                  ),
                  sleep: () =>
                    new Promise((resolve) => setTimeout(resolve, 500)),
                  ...end(),
                },
                { runId: 'run-stopped' },
              );
              expect(result).toMatchObject({
                cancelled: true,
                billableMs: free ? 0 : 5_000,
              });
            } finally {
              clock.mockRestore();
            }
          },
        );

        it.each([
          ['its reservation was lost', true, false, 0],
          ['its load test went over a limit', false, false, 5_000],
          [
            'the user cancelled it and the worker then stopped',
            null,
            true,
            5_000,
          ],
        ])(
          'charges for a stopped run by who stopped it: %s',
          async (_name, outage, shutdown, billableMs) => {
            const now = Date.now();
            const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
            try {
              const result = await run(
                {
                  startKubernetesCancellationPoller: jest.fn(
                    (_runId, _jobName, onCancelled) => onCancelled(!!outage),
                  ),
                  waitForExecutionOutcome: jest.fn(
                    (_pod, _workspace, _timeout, seen) => {
                      Object.assign(seen, { startedAtMs: now - 5_000 });
                      if (shutdown)
                        service['shutdownDeletedRunIds'].add('run-stopped');
                      return Promise.reject(copyStalled());
                    },
                  ),
                },
                { runId: 'run-stopped' },
              );
              expect(result).toMatchObject({ started: true, billableMs });
            } finally {
              clock.mockRestore();
            }
          },
        );

        it('does not ask once the worker shutdown has stopped the run', async () => {
          const read = jest.fn(deleting);
          usePodReads(read);
          const result = await run({
            waitForExecutionOutcome: jest.fn(
              (_pod, _workspace, _timeout, seen) => {
                Object.assign(seen, { startedAtMs: Date.now() - 5_000 });
                for (const key of service['runningJobs'].keys())
                  service['shutdownDeletedRunIds'].add(key);
                return Promise.reject(copyStalled());
              },
            ),
          });
          expect(result).toMatchObject({
            interrupted: true,
            started: true,
            billableMs: 0,
          });
          expect(read).not.toHaveBeenCalled();
        });

        it('does not bill the time that check takes', async () => {
          const now = Date.now();
          const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
          try {
            const result = await after(() => {
              clock.mockReturnValue(now + 5_000);
              return readable();
            }, copyStalled());
            expect(result.billableMs).toBe(5_000);
            // Kubernetes needs a moment to show that a machine shut down.
            expect(service['sleep']).toHaveBeenCalledWith(5_000);
          } finally {
            clock.mockRestore();
          }
        });

        it('is billed when the test itself made its files too large', async () => {
          const result = await after(
            () => Promise.reject(refused()),
            new ExecutionOutputError(EXECUTION_OUTPUT_TOO_LARGE_ERROR),
          );
          expect(result.runnerFault).toBe('output');
          expect(result.billableMs).toBeGreaterThan(0);
        });
      });

      it('never shows the cluster address in the reason of a run that lost the API', async () => {
        const raw =
          'request to https://10.0.0.1:6443/api failed, reason: connect ECONNREFUSED 10.0.0.1:6443';
        const result = await run({
          waitForExecutionOutcome: jest.fn().mockRejectedValue(new Error(raw)),
        });
        expect(result).toMatchObject({
          error: CLUSTER_LOST_ERROR,
          stderr: CLUSTER_LOST_ERROR,
        });
      });
    });

    it('does not bill for the outage that ended a run', async () => {
      jest.useFakeTimers();
      const startedAt = Date.now();
      const evidence = { startedAtMs: null, finishedAtMs: null };
      service['readExecutionExitCode'] = jest.fn().mockResolvedValue(null);
      usePodReads(
        jest.fn(async () => {
          if (Date.now() - startedAt < 15_000)
            return podState({ running: { startedAt: new Date(startedAt) } });
          throw new Error('ECONNREFUSED');
        }),
      );
      const failure = expect(
        service['waitForExecutionOutcome'](
          'pod',
          '/tmp/run',
          600_000,
          evidence,
          jest.fn().mockResolvedValue(undefined),
        ),
      ).rejects.toThrow('ECONNREFUSED');
      await jest.advanceTimersByTimeAsync(150_000);
      await failure;
      expect(computeBillableMs(evidence, 600_000)).toBeLessThan(20_000);
      expect(computeBillableMs(evidence, 600_000)).toBeGreaterThan(14_000);
      expect(evidence).toMatchObject({ apiFailedAtMs: expect.any(Number) });
    });

    it('retries a cancellation whose delete failed during an outage, one delete at a time', async () => {
      jest.useFakeTimers();
      let running = 0;
      let most = 0;
      const deleteNamespacedJob = jest.fn(async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        running--;
        if (deleteNamespacedJob.mock.calls.length < 3)
          throw new Error('connect ECONNREFUSED');
      });
      service['batchApi'] = { deleteNamespacedJob } as unknown as NonNullable<
        (typeof service)['batchApi']
      >;
      const onCancelled = jest.fn();
      service.abortRun('run-9');
      service['startKubernetesCancellationPoller'](
        'run-9',
        'job-9',
        onCancelled,
      );
      await jest.advanceTimersByTimeAsync(30_000);
      expect(deleteNamespacedJob).toHaveBeenCalledTimes(3);
      expect(most).toBe(1);
      expect(onCancelled).toHaveBeenCalledTimes(1);
      expect(service['activeCancellationIntervals'].size).toBe(0);
    });

    it.each([
      ['a file it cannot read', 'tar: ./x: Permission denied', undefined],
      ['a file in place of a folder', '', ['a', 'a/b']],
      ['garbage instead of an archive', '', null],
    ])('blames the run for %s', async (_name, stderrText, entries) => {
      // fs/promises is mocked in this file.
      const root = mkdtempSync(path.join(os.tmpdir(), 'ce-output-'));
      try {
        let archive = Buffer.alloc(0);
        if (entries)
          archive = Buffer.concat([
            ...entries.map((name) => {
              const header = new tar.Header({
                path: name,
                type: 'File',
                size: 0,
                mode: 0o644,
              });
              const block = Buffer.alloc(512);
              header.encode(block, 0);
              return block;
            }),
            Buffer.alloc(1024),
          ]);
        else if (entries === null) archive = Buffer.alloc(2048, 'x');
        service['execClient'] = {
          exec: jest.fn(
            async (
              _n,
              _p,
              _c,
              _cmd,
              stdout: Writable,
              stderr: Writable,
              _stdin,
              _tty,
              onExit: (status: unknown) => void,
            ) => {
              const socket = openSocket();
              setImmediate(() => {
                if (archive.length > 0) stdout.write(archive);
                if (stderrText) stderr.write(Buffer.from(stderrText));
                onExit({ status: 'Success' });
                socket.close();
              });
              return socket;
            },
          ),
        } as unknown as NonNullable<(typeof service)['execClient']>;
        await expect(
          service['extractPodArtifacts'](
            'pod',
            '/tmp/run/report',
            root,
            '/tmp/run',
          ),
        ).rejects.toBeInstanceOf(ExecutionOutputError);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('keeps only the start of what an exec in the pod prints', async () => {
      service['execClient'] = {
        exec: jest.fn(async (...args: unknown[]) => {
          const socket = openSocket();
          setImmediate(() => {
            const stdout = args[4] as Writable;
            for (let i = 0; i < 10; i++) stdout.write(Buffer.alloc(3000, '1'));
            (args[8] as (status: unknown) => void)({ status: 'Success' });
            socket.close();
          });
          return socket;
        }),
      } as unknown as NonNullable<(typeof service)['execClient']>;
      const text = await service['execInPod']('pod', ['cat']);
      expect(text).toHaveLength(4096);
    });

    it.each([
      ['succeeds', { status: 'Success' }, true],
      [
        'exits with an error code',
        { status: 'Failure', reason: 'NonZeroExitCode' },
        false,
      ],
      [
        'is cut off inside the cluster',
        { status: 'Failure', code: 500, reason: 'InternalError' },
        false,
      ],
      ['closes without a status', undefined, false],
    ])(
      'takes the answer of an exec only when the command succeeded: it %s',
      async (_name, status, ran) => {
        service['execClient'] = {
          exec: jest.fn(async (...args: unknown[]) => {
            const socket = openSocket();
            setImmediate(() => {
              if (status) (args[8] as (value: unknown) => void)(status);
              socket.close();
            });
            return socket;
          }),
        } as unknown as NonNullable<(typeof service)['execClient']>;
        await expect(
          service['readExecutionExitCode']('pod', '/tmp/run/exit'),
        ).resolves.toBe(ran ? null : undefined);
        const signal = service['signalExecutionExit']('pod', '/tmp/run');
        if (ran) await expect(signal).resolves.toBeUndefined();
        else await expect(signal).rejects.toThrow('pod');
      },
    );

    it('counts a stuck exec connection as the cluster being unavailable', async () => {
      jest.useFakeTimers();
      const stuck = service['waitForExecSocket'](
        openSocket(),
        'transfer',
      ).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(isClusterUnavailable(await stuck)).toBe(true);
    });

    describe('the signal that lets a finished pod exit', () => {
      const lost = () =>
        Promise.reject(new Error('Unexpected server response: 500'));
      /** The script has finished; its pod exits once a signal arrives, unless something keeps running in it. */
      const readUntilExit = (signal: jest.Mock, runsOn = false) => {
        jest.useFakeTimers();
        const startedAt = new Date();
        let exited = false;
        service['readExecutionExitCode'] = jest.fn().mockResolvedValue(0);
        service['signalExecutionExit'] = async () => {
          await signal();
          exited = !runsOn;
        };
        usePodReads(
          jest.fn(async () =>
            podState(
              exited
                ? { terminated: { exitCode: 0, startedAt } }
                : { running: { startedAt } },
            ),
          ),
        );
        return readOutcome();
      };

      it('is sent again until it arrives', async () => {
        const signal = jest
          .fn()
          .mockImplementationOnce(lost)
          .mockImplementationOnce(lost);
        const outcome = readUntilExit(signal);
        await jest.advanceTimersByTimeAsync(20_000);
        await expect(outcome).resolves.toMatchObject({
          exitCode: 0,
          timedOut: false,
        });
        expect(signal).toHaveBeenCalledTimes(3);
      });

      it('is not reported as a timeout of the script when it never arrives', async () => {
        const outcome = expect(
          readUntilExit(jest.fn().mockImplementation(lost)),
        ).rejects.toThrow(CLUSTER_LOST_ERROR);
        await jest.advanceTimersByTimeAsync(200_000);
        await outcome;
      });

      it('leaves a script that runs on after it a timeout', async () => {
        // A script can write the completion marker itself.
        const signal = jest.fn();
        const outcome = readUntilExit(signal, true);
        await jest.advanceTimersByTimeAsync(200_000);
        await expect(outcome).resolves.toMatchObject({ timedOut: true });
        expect(signal).toHaveBeenCalledTimes(1);
      });
    });

    it('keeps retrying the delete of a cancelled run when an older lookup answers last', async () => {
      jest.useFakeTimers();
      const deleteExecutionJob = jest
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      service['deleteExecutionJob'] = deleteExecutionJob;
      service['cancellationService'] = {
        // Redis is slow for the first look, and has no cancellation: this one is an abort.
        isCancelled: jest
          .fn()
          .mockImplementationOnce(
            () => new Promise((resolve) => setTimeout(resolve, 1_500, false)),
          )
          .mockResolvedValue(false),
      } as unknown as (typeof service)['cancellationService'];
      const onCancelled = jest.fn();
      service['startKubernetesCancellationPoller'](
        'run-10',
        'job-10',
        onCancelled,
      );
      await jest.advanceTimersByTimeAsync(1_100);
      service.abortRun('run-10');
      await jest.advanceTimersByTimeAsync(10_000);
      expect(deleteExecutionJob).toHaveBeenCalledTimes(2);
      expect(onCancelled).toHaveBeenCalledTimes(1);
      expect(service['activeCancellationIntervals'].size).toBe(0);
    });

    it('does not take a failed artifact transfer without a message for an empty report', async () => {
      service['execClient'] = {
        exec: jest.fn(async (...args: unknown[]) => {
          const socket = openSocket();
          setImmediate(() => {
            (args[8] as (value: unknown) => void)({
              status: 'Failure',
              reason: 'NonZeroExitCode',
            });
            socket.close();
          });
          return socket;
        }),
      } as unknown as NonNullable<(typeof service)['execClient']>;
      const error = await service['capturePodTarStream'](
        'pod',
        '/tmp/run',
      ).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(ExecutionOutputError);
      expect(error).toEqual(
        new Error('The report files could not be copied from the runner'),
      );
    });
  });

  describe('waitForExecutionPod', () => {
    it('returns pod name as soon as the pod exists, even while Pending', async () => {
      (service as any).coreApi = {
        listNamespacedPod: jest.fn().mockResolvedValue({
          items: [
            {
              metadata: { name: 'sc-exec-abc123' },
              status: { phase: 'Pending' },
            },
          ],
        }),
      };

      const podName = await (service as any).waitForExecutionPod('test-job');
      expect(podName).toBe('sc-exec-abc123');
    });
  });
});
