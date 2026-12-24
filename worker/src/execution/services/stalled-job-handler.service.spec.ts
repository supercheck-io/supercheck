import { PgDialect } from 'drizzle-orm/pg-core';
import { StalledJobHandlerService } from './stalled-job-handler.service';

describe('StalledJobHandlerService', () => {
  it.each([
    ['fresh callback', new Date(), null, false, false, false],
    [
      'stale callback with live pod',
      new Date(Date.now() - 180_000),
      null,
      true,
      false,
      true,
    ],
    [
      'stale callback after queue/pod loss',
      new Date(Date.now() - 180_000),
      null,
      false,
      true,
      true,
    ],
    ['legacy active queue', null, null, false, false, false],
  ])(
    'preserves execution liveness during recovery: %s',
    async (_name, heartbeatAt, finishedAt, podActive, recover, checkPod) => {
      const transaction = jest.fn().mockResolvedValue(undefined);
      const database = {
        select: () => ({
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy() {
                  return this;
                },
                limit: async () => [
                  {
                    id: 'run-id',
                    jobId: null,
                    status: 'running',
                    startedAt: new Date(Date.now() - 90 * 60_000),
                    createdAt: new Date(),
                    location: null,
                    callbackHeartbeatAt: heartbeatAt,
                    callbackFinishedAt: finishedAt,
                    callbackRevokedAt: null,
                  },
                ],
              }),
            }),
          }),
        }),
        transaction,
      };
      const hasActiveExecution = jest.fn().mockResolvedValue(podActive);
      const service = new StalledJobHandlerService(
        { db: database } as never,
        { get: jest.fn() } as never,
        { hasActiveExecution } as never,
        { handleJobNotifications: jest.fn() } as never,
      );
      const state = service as unknown as {
        redisClient: object;
        isBullMqJobActive: () => Promise<boolean>;
        checkAndHandleStalledJobs: () => Promise<void>;
      };
      state.redisClient = {};
      const queueActive = jest
        .spyOn(state, 'isBullMqJobActive')
        .mockResolvedValue(true);
      await state.checkAndHandleStalledJobs();
      expect(transaction).toHaveBeenCalledTimes(recover ? 1 : 0);
      expect(hasActiveExecution).toHaveBeenCalledTimes(checkPod ? 1 : 0);
      if (heartbeatAt) expect(queueActive).not.toHaveBeenCalled();
      else expect(queueActive).toHaveBeenCalled();
    },
  );

  it.each([
    ['cancelled by the user', 'Cancellation requested by user', true, false],
    [
      'cancelled, with the API away',
      'Cancellation requested by user',
      true,
      true,
    ],
    ['not cancelled', null, false, false],
  ])(
    'handles a live pod whose worker died: %s',
    async (_name, errorDetails, stopped, apiAway) => {
      const transaction = jest.fn();
      const stopExecution = apiAway
        ? jest.fn().mockRejectedValue(new Error('api away'))
        : jest.fn().mockResolvedValue(undefined);
      const run = {
        id: 'run-id',
        jobId: null,
        status: 'running',
        errorDetails,
        startedAt: new Date(Date.now() - 5 * 60_000),
        createdAt: new Date(),
        location: null,
        callbackHeartbeatAt: new Date(Date.now() - 180_000),
        callbackFinishedAt: null,
        callbackRevokedAt: null,
      };
      const chain = {
        from: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async () => [run],
      };
      const service = new StalledJobHandlerService(
        { db: { select: () => chain, transaction } } as never,
        { get: jest.fn() } as never,
        {
          hasActiveExecution: jest.fn().mockResolvedValue(true),
          stopExecution,
        } as never,
        { handleJobNotifications: jest.fn() } as never,
      );
      const state = service as unknown as {
        redisClient: object;
        checkAndHandleStalledJobs: () => Promise<void>;
      };
      state.redisClient = {};
      await state.checkAndHandleStalledJobs();
      expect(stopExecution.mock.calls).toEqual(stopped ? [['run-id']] : []);
      // Closed by a later sweep, once the pod is gone.
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it('awaits BullMQ queue shutdown before disconnecting Redis', async () => {
    const service = new StalledJobHandlerService(
      {} as any,
      { get: jest.fn() } as any,
      {} as any,
      { handleJobNotifications: jest.fn() } as never,
    );
    const lifecycle: string[] = [];
    const queue = {
      close: jest.fn(async () => {
        lifecycle.push('queue-close-start');
        await Promise.resolve();
        lifecycle.push('queue-close-finished');
      }),
    };
    const redisClient = {
      disconnect: jest.fn(() => lifecycle.push('redis-disconnect')),
    };
    (service as any).queues.set('execution', queue);
    (service as any).redisClient = redisClient;

    await service.onModuleDestroy();

    expect(queue.close).toHaveBeenCalledTimes(1);
    expect(redisClient.disconnect).toHaveBeenCalledTimes(1);
    expect(lifecycle).toEqual([
      'queue-close-start',
      'queue-close-finished',
      'redis-disconnect',
    ]);
  });
  it('does not fail a run whose BullMQ job is paused', async () => {
    const service = new StalledJobHandlerService(
      {} as never,
      { get: jest.fn() } as never,
      {} as never,
      { handleJobNotifications: jest.fn() } as never,
    );
    const state = service as unknown as {
      redisClient: object;
      queues: Map<string, object>;
      isBullMqJobActive(
        runId: string,
        location: string | null,
      ): Promise<boolean>;
    };
    state.redisClient = {};
    state.queues.set('playwright-global', {
      getJob: async () => ({ getState: async () => 'waiting' }),
    });
    expect(await state.isBullMqJobActive('paused-run', null)).toBe(true);
  });

  it.each([
    ['orphaned', false, false, true],
    ['still in BullMQ', true, false, false],
    ['waiting in the capacity queue', false, true, false],
  ])(
    'sweeps a plain queued run past the threshold: %s',
    async (_name, queueActive, capacityQueued, recover) => {
      const transaction = jest.fn().mockResolvedValue(undefined);
      const database = {
        select: () => ({
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy() {
                  return this;
                },
                limit: async () => [
                  {
                    id: 'queued-run',
                    jobId: null,
                    status: 'queued',
                    errorDetails: null,
                    startedAt: null,
                    createdAt: new Date(Date.now() - 31 * 60_000),
                    location: null,
                    callbackHeartbeatAt: null,
                    callbackFinishedAt: null,
                    callbackRevokedAt: null,
                  },
                ],
              }),
            }),
          }),
        }),
        transaction,
      };
      const service = new StalledJobHandlerService(
        { db: database } as never,
        { get: jest.fn() } as never,
        { hasActiveExecution: jest.fn().mockResolvedValue(false) } as never,
        { handleJobNotifications: jest.fn() } as never,
      );
      const state = service as unknown as {
        redisClient: object;
        isBullMqJobActive: () => Promise<boolean>;
        checkAndHandleStalledJobs: () => Promise<void>;
      };
      state.redisClient = {
        exists: jest.fn().mockResolvedValue(capacityQueued ? 1 : 0),
      };
      jest.spyOn(state, 'isBullMqJobActive').mockResolvedValue(queueActive);
      await state.checkAndHandleStalledJobs();
      expect(transaction).toHaveBeenCalledTimes(recover ? 1 : 0);
    },
  );

  it('reads orphaned queued runs in their own query, so skipped rows cannot crowd them out', async () => {
    const select = jest.fn(() => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({
            orderBy() {
              return this;
            },
            limit: async () => [],
          }),
        }),
      }),
    }));
    const service = new StalledJobHandlerService(
      { db: { select } } as never,
      { get: jest.fn() } as never,
      {} as never,
      { handleJobNotifications: jest.fn() } as never,
    );
    const state = service as unknown as {
      redisClient: object;
      checkAndHandleStalledJobs: () => Promise<void>;
    };
    state.redisClient = {};
    await state.checkAndHandleStalledJobs();
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('sweeps oldest runs first, so a backlog over the limit does not starve them', async () => {
    const orderBy = jest.fn().mockReturnValue({ limit: async () => [] });
    const select = jest.fn(() => ({
      from: () => ({ leftJoin: () => ({ where: () => ({ orderBy }) }) }),
    }));
    const service = new StalledJobHandlerService(
      { db: { select } } as never,
      { get: jest.fn() } as never,
      {} as never,
      { handleJobNotifications: jest.fn() } as never,
    );
    const state = service as unknown as {
      redisClient: object;
      checkAndHandleStalledJobs: () => Promise<void>;
    };
    state.redisClient = {};
    await state.checkAndHandleStalledJobs();
    expect(orderBy).toHaveBeenCalledTimes(2);
    for (const [order] of orderBy.mock.calls) {
      const { sql } = new PgDialect().sqlToQuery(order);
      expect(sql).toBe('"runs"."created_at" asc');
    }
  });

  it('settles jobs left running even when no run is active', async () => {
    const settleJobsWithoutActiveRuns = jest.fn().mockResolvedValue(1);
    const service = new StalledJobHandlerService(
      {
        db: {
          select: () => ({
            from: () => ({
              leftJoin: () => ({
                where: () => ({
                  orderBy() {
                    return this;
                  },
                  limit: async () => [],
                }),
              }),
            }),
          }),
        },
        settleJobsWithoutActiveRuns,
      } as never,
      { get: jest.fn() } as never,
      {} as never,
      { handleJobNotifications: jest.fn() } as never,
    );
    const state = service as unknown as {
      redisClient: object;
      checkAndHandleStalledJobs: () => Promise<void>;
    };
    state.redisClient = {};
    await state.checkAndHandleStalledJobs();
    expect(settleJobsWithoutActiveRuns).toHaveBeenCalledTimes(1);
  });

  it('still sweeps stalled runs when settling jobs fails', async () => {
    const select = jest.fn(() => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({
            orderBy() {
              return this;
            },
            limit: async () => [],
          }),
        }),
      }),
    }));
    const service = new StalledJobHandlerService(
      {
        db: { select },
        settleJobsWithoutActiveRuns: jest
          .fn()
          .mockRejectedValue(new Error('db down')),
      } as never,
      { get: jest.fn() } as never,
      {} as never,
      { handleJobNotifications: jest.fn() } as never,
    );
    const state = service as unknown as {
      redisClient: object;
      checkAndHandleStalledJobs: () => Promise<void>;
    };
    state.redisClient = {};
    await expect(state.checkAndHandleStalledJobs()).resolves.toBeUndefined();
    expect(select).toHaveBeenCalledTimes(2);
  });

  it.each([[undefined], [new Error('status sync down')]])(
    'recomputes the job of a stalled run from its runs, like a normal completion (sync error: %s)',
    async (syncError) => {
      const database = {
        select: () => ({
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy() {
                  return this;
                },
                limit: async () => [
                  {
                    id: 'run-id',
                    jobId: 'job-id',
                    status: 'running',
                    startedAt: new Date(Date.now() - 90 * 60_000),
                    createdAt: new Date(),
                    location: null,
                    callbackHeartbeatAt: new Date(Date.now() - 180_000),
                    callbackFinishedAt: null,
                    callbackRevokedAt: null,
                  },
                ],
              }),
            }),
          }),
        }),
        transaction: jest.fn().mockResolvedValue(undefined),
      };
      const syncJobStatusFromRuns = syncError
        ? jest.fn().mockRejectedValue(syncError)
        : jest.fn().mockResolvedValue(undefined);
      const service = new StalledJobHandlerService(
        {
          db: database,
          syncJobStatusFromRuns,
          settleJobsWithoutActiveRuns: jest.fn().mockResolvedValue(0),
        } as never,
        { get: jest.fn() } as never,
        { hasActiveExecution: jest.fn().mockResolvedValue(false) } as never,
        { handleJobNotifications: jest.fn() } as never,
      );
      const state = service as unknown as {
        redisClient: object;
        isBullMqJobActive: () => Promise<boolean>;
        checkAndHandleStalledJobs: () => Promise<void>;
      };
      state.redisClient = {};
      jest.spyOn(state, 'isBullMqJobActive').mockResolvedValue(false);
      await expect(state.checkAndHandleStalledJobs()).resolves.toBeUndefined();
      expect(syncJobStatusFromRuns).toHaveBeenCalledWith('job-id');
    },
  );

  it.each([
    ['a stalled run', 'Execution timed out', false],
    ['a cancelled run', 'cancelled-marker', true],
  ])(
    'sends the job failure notification for %s',
    async (_n, details, cancelled) => {
      const { RUN_CANCELLATION_MARKER } = jest.requireActual(
        '../../common/services/cancellation.service',
      );
      const database = {
        select: () => ({
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy() {
                  return this;
                },
                limit: async () => [
                  {
                    id: 'run-id',
                    jobId: 'job-id',
                    status: 'running',
                    startedAt: new Date(Date.now() - 90 * 60_000),
                    createdAt: new Date(),
                    location: null,
                    callbackHeartbeatAt: new Date(Date.now() - 180_000),
                    callbackFinishedAt: null,
                    callbackRevokedAt: null,
                  },
                ],
              }),
            }),
          }),
        }),
        transaction: jest.fn().mockResolvedValue([
          {
            id: 'run-id',
            jobId: 'job-id',
            location: null,
            errorDetails:
              details === 'cancelled-marker'
                ? RUN_CANCELLATION_MARKER
                : details,
          },
        ]),
        query: {
          runs: {
            findMany: jest
              .fn()
              .mockResolvedValue([
                { id: 'run-id', jobId: 'job-id', status: 'error' },
              ]),
          },
        },
      };
      const handleJobNotifications = jest
        .fn()
        .mockRejectedValue(new Error('notify down'));
      const service = new StalledJobHandlerService(
        {
          db: database,
          syncJobStatusFromRuns: jest
            .fn()
            .mockRejectedValue(new Error('status sync down')),
        } as never,
        { get: jest.fn() } as never,
        { hasActiveExecution: jest.fn().mockResolvedValue(false) } as never,
        { handleJobNotifications } as never,
      );
      const state = service as unknown as {
        redisClient: object;
        isBullMqJobActive: () => Promise<boolean>;
        checkAndHandleStalledJobs: () => Promise<void>;
      };
      state.redisClient = {};
      jest.spyOn(state, 'isBullMqJobActive').mockResolvedValue(false);
      await expect(state.checkAndHandleStalledJobs()).resolves.toBeUndefined();
      expect(handleJobNotifications).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'job-id',
          runId: 'run-id',
          finalStatus: 'error',
          cancelled,
        }),
      );
    },
  );
});
