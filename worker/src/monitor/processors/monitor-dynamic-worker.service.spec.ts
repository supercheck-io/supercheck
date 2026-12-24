import { ExecutionCapacityError } from '../../execution/services/execution-admission.service';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
jest.mock('bullmq', () => ({
  DelayedError: jest.requireActual('bullmq').DelayedError,
  UnrecoverableError: jest.requireActual('bullmq').UnrecoverableError,
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
    pause: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock('../monitor.service', () => ({
  MonitorService: class {},
  CheckInterruptedError: class extends Error {},
  MonitorAggregationBusyError: class extends Error {
    readonly retryAfterMs = 60000;
  },
  isForeignKeyViolation: (e: { code?: string } | undefined) =>
    e?.code === '23503',
}));
jest.mock('../../db/db.service', () => ({ DbService: class {} }));
jest.mock('../../common/heartbeat/heartbeat.service', () => ({
  HeartbeatService: class {},
}));

import { EventEmitter } from 'events';
import { ConfigService } from '@nestjs/config';
import { Worker, Job, UnrecoverableError, DelayedError } from 'bullmq';
import { clearLocationCapabilityCache } from '../../common/location/location-capability';
import { resetWorkerQueuesForTests } from '../../common/worker-queues';
import { MonitorJobDataDto } from '../dto/monitor-job.dto';
import { EXECUTE_MONITOR_JOB_NAME } from '../monitor.constants';
import Redis from 'ioredis';
import {
  MonitorDynamicWorkerService,
  ResultNotKeptError,
} from './monitor-dynamic-worker.service';
import {
  MonitorService,
  MonitorAggregationBusyError,
  CheckInterruptedError,
} from '../monitor.service';
import { DbService } from '../../db/db.service';
import { HeartbeatService } from '../../common/heartbeat/heartbeat.service';

/** Both shutdown hooks, in the order Nest runs them. */
async function destroy(service: MonitorDynamicWorkerService): Promise<void> {
  await service.onModuleDestroy();
  await service.onApplicationShutdown();
}

describe('MonitorDynamicWorkerService lifecycle', () => {
  it('does not let a disabled location draining its check delay the executor drain', async () => {
    const { service } = setup('eu');
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu'] }),
    );
    const worker = service['workers'].get('monitor-eu')!;
    let finishCheck!: () => void;
    let closing!: () => void;
    const closeStarted = new Promise<void>((resolve) => {
      closing = resolve;
    });
    (worker.close as jest.Mock).mockImplementationOnce(() => {
      closing();
      return new Promise<void>((resolve) => (finishCheck = resolve));
    });
    const disable = service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: [] }),
    );
    await closeStarted;

    await expect(service.onModuleDestroy()).resolves.toBeUndefined();

    finishCheck();
    await Promise.all([disable, service.onApplicationShutdown()]);
  });

  it('defers a synthetic check while its organization slot is occupied', async () => {
    const { service } = setup();
    const executeMonitor = jest
      .fn()
      .mockRejectedValue(new ExecutionCapacityError('occupied'));
    const saveDistributedMonitorResult = jest.fn();
    Object.assign(service['monitorService'], {
      executeMonitor,
      saveDistributedMonitorResult,
    });
    jest
      .spyOn(service as any, 'assertBrowserCapability')
      .mockResolvedValue(undefined);
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: { executionLocation: 'local', type: 'synthetic_test' },
      token: 'token',
      moveToDelayed,
      updateData: jest.fn().mockResolvedValue(undefined),
    };
    await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
      jest.requireActual('bullmq').DelayedError,
    );
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
    expect(saveDistributedMonitorResult).not.toHaveBeenCalled();
  });

  it('does not record downtime when a check gave up waiting for an execution slot', async () => {
    const { service } = setup();
    const saveDistributedMonitorResult = jest.fn();
    Object.assign(service['monitorService'], { saveDistributedMonitorResult });
    const job = {
      data: {
        monitorId: 'm1',
        executionGroupId: 'g1',
        executionLocation: 'local',
        expectedLocations: ['local'],
        _capacityGaveUp: true,
      },
      attemptsMade: 1,
      getState: jest.fn().mockResolvedValue('failed'),
    };
    await service['handleFinalJobFailure'](
      job as never,
      new Error('capacity stayed occupied'),
    );
    expect(saveDistributedMonitorResult).not.toHaveBeenCalled();
  });

  it('aborts the monitor cycle of a check that gave up, so its deadline records no false down', async () => {
    const { service } = setup();
    const abortMonitorCycle = jest.fn().mockResolvedValue(undefined);
    Object.assign(service['monitorService'], { abortMonitorCycle });
    const job = {
      data: {
        monitorId: 'm1',
        executionGroupId: 'g1',
        executionLocation: 'local',
        expectedLocations: ['local'],
        monitorCycle: true,
        _capacityGaveUp: true,
      },
      attemptsMade: 1,
      getState: jest.fn().mockResolvedValue('failed'),
    };
    await service['handleFinalJobFailure'](job as never, new Error('busy'));
    expect(abortMonitorCycle).toHaveBeenCalledWith('g1');
  });

  it('leaves a check outside a monitor cycle alone when it gives up', async () => {
    const { service } = setup();
    const abortMonitorCycle = jest.fn();
    Object.assign(service['monitorService'], { abortMonitorCycle });
    await service['abortCycleOf']({
      data: { monitorId: 'm1', executionGroupId: 'g1' },
    } as never);
    expect(abortMonitorCycle).not.toHaveBeenCalled();
  });

  it('closes a skipped regional group without recording a failed check', async () => {
    const { service } = setup();
    const skipDistributedMonitorGroup = jest.fn().mockResolvedValue(undefined);
    Object.assign(service['monitorService'], {
      executeMonitor: jest.fn().mockResolvedValue(null),
      skipDistributedMonitorGroup,
    });
    jest
      .spyOn(service as any, 'assertBrowserCapability')
      .mockResolvedValue(undefined);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: {
        monitorId: 'm1',
        executionGroupId: 'g1',
        executionLocation: 'local',
        expectedLocations: ['local', 'eu'],
        monitorCycle: true,
      },
      updateData: jest.fn().mockResolvedValue(undefined),
    };
    expect(await service['processJob'](job as never)).toEqual([]);
    expect(skipDistributedMonitorGroup).toHaveBeenCalledWith('m1', 'g1', true);
  });

  it('retries only group closure after capacity was exhausted, never the check', async () => {
    const { service } = setup();
    const executeMonitor = jest.fn();
    const skipDistributedMonitorGroup = jest.fn().mockResolvedValue(undefined);
    Object.assign(service['monitorService'], {
      executeMonitor,
      skipDistributedMonitorGroup,
    });
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: {
        monitorId: 'm1',
        executionGroupId: 'g1',
        executionLocation: 'local',
        _capacityGaveUp: true,
      },
    };
    expect(await service['processJob'](job as never)).toEqual([]);
    expect(executeMonitor).not.toHaveBeenCalled();
    expect(skipDistributedMonitorGroup).toHaveBeenCalledWith('m1', 'g1', false);
  });

  it.each([
    ['capacity-blocked', new ExecutionCapacityError('busy'), true],
    ['interrupted', new CheckInterruptedError('lost'), true],
    [
      'interrupted (Redis-aggregated)',
      new CheckInterruptedError('lost'),
      false,
    ],
  ])(
    'drops only the %s region, keeping the other regions',
    async (_name, error, monitorCycle) => {
      const { service } = setup();
      const skipDistributedMonitorGroup = jest
        .fn()
        .mockResolvedValue(undefined);
      const dropStaleRegion = jest.fn().mockResolvedValue(undefined);
      const executeMonitor = jest.fn().mockRejectedValue(error);
      Object.assign(service['monitorService'], {
        executeMonitor,
        skipDistributedMonitorGroup,
        dropStaleRegion,
        lostRegionDecides: jest.fn().mockResolvedValue(false),
      });
      jest
        .spyOn(service as any, 'assertBrowserCapability')
        .mockResolvedValue(undefined);
      const job = {
        name: EXECUTE_MONITOR_JOB_NAME,
        data: {
          monitorId: 'm1',
          executionGroupId: 'g1',
          executionLocation: 'local',
          monitorCycle,
        },
        updateData: jest.fn().mockResolvedValue(undefined),
        moveToDelayed: jest.fn(),
      };
      expect(await service['processJob'](job as never)).toEqual([]);
      expect(dropStaleRegion).toHaveBeenCalledWith(
        'm1',
        'g1',
        'local',
        monitorCycle,
        undefined,
      );
      expect(skipDistributedMonitorGroup).not.toHaveBeenCalled();
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(job.updateData).toHaveBeenCalledWith(
        expect.objectContaining({ _regionDropped: true }),
      );
    },
  );

  it.each([true, false])(
    'gives no verdict when leaving out the interrupted region would change the status (cycle: %s)',
    async (monitorCycle) => {
      const { service } = setup();
      const skipDistributedMonitorGroup = jest
        .fn()
        .mockResolvedValue(undefined);
      const dropStaleRegion = jest.fn();
      const lostRegionDecides = jest.fn().mockResolvedValue(true);
      Object.assign(service['monitorService'], {
        executeMonitor: jest
          .fn()
          .mockRejectedValue(new CheckInterruptedError('lost')),
        skipDistributedMonitorGroup,
        dropStaleRegion,
        lostRegionDecides,
      });
      jest
        .spyOn(service as any, 'assertBrowserCapability')
        .mockResolvedValue(undefined);
      const job = {
        name: EXECUTE_MONITOR_JOB_NAME,
        data: {
          monitorId: 'm1',
          executionGroupId: 'g1',
          executionLocation: 'eu',
          expectedLocations: ['us', 'eu'],
          monitorCycle,
        },
        updateData: jest.fn().mockResolvedValue(undefined),
      };
      expect(await service['processJob'](job as never)).toEqual([]);
      // Without eu, us alone would read as a recovery.
      expect(dropStaleRegion).not.toHaveBeenCalled();
      expect(lostRegionDecides).toHaveBeenCalledWith('m1', 'eu', ['us', 'eu']);
      expect(skipDistributedMonitorGroup).toHaveBeenCalledTimes(1);
      expect(skipDistributedMonitorGroup).toHaveBeenCalledWith(
        'm1',
        'g1',
        monitorCycle,
      );
    },
  );

  it('delays only closure when a skipped group is busy, without retrying execution', async () => {
    const { service } = setup();
    const executeMonitor = jest.fn();
    const skipDistributedMonitorGroup = jest
      .fn()
      .mockRejectedValue(new MonitorAggregationBusyError());
    Object.assign(service['monitorService'], {
      executeMonitor,
      skipDistributedMonitorGroup,
    });
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      token: 't',
      data: {
        monitorId: 'm1',
        executionGroupId: 'g1',
        executionLocation: 'local',
        _groupSkipped: true,
      },
      updateData: jest.fn().mockResolvedValue(undefined),
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
    };
    await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
      jest.requireActual('bullmq').DelayedError,
    );
    expect(executeMonitor).not.toHaveBeenCalled();
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 't');
  });

  describe('closing a skipped group', () => {
    const skippedJob = (extra: Record<string, unknown> = {}) => ({
      name: EXECUTE_MONITOR_JOB_NAME,
      token: 't',
      data: {
        monitorId: 'm1',
        executionGroupId: 'g1',
        executionLocation: 'local',
        _groupSkipped: true,
        ...extra,
      },
      updateData: jest.fn().mockResolvedValue(undefined),
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
    });
    const withClosure = (skipDistributedMonitorGroup: jest.Mock) => {
      const { service } = setup();
      Object.assign(service['monitorService'], {
        executeMonitor: jest.fn(),
        skipDistributedMonitorGroup,
      });
      return service;
    };

    it('counts each busy wait so it can be capped', async () => {
      const service = withClosure(
        jest.fn().mockRejectedValue(new MonitorAggregationBusyError()),
      );
      const job = skippedJob({ _aggregationBusyRetries: 4 });
      await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
        jest.requireActual('bullmq').DelayedError,
      );
      expect(job.data).toMatchObject({ _aggregationBusyRetries: 5 });
      expect(job.updateData).toHaveBeenCalledWith(
        expect.objectContaining({ _aggregationBusyRetries: 5 }),
      );
    });

    it('gives up for good once the aggregation lease has stayed busy for the whole cap', async () => {
      const service = withClosure(
        jest.fn().mockRejectedValue(new MonitorAggregationBusyError()),
      );
      const job = skippedJob({ _aggregationBusyRetries: 30 });
      await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      // A permanent failure, not another delay: BullMQ then runs the final-failure handler, which aborts the
      // cycle without recording downtime because the group is marked skipped.
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('still closes the group when the skip flags cannot be persisted', async () => {
      const skipDistributedMonitorGroup = jest
        .fn()
        .mockResolvedValue(undefined);
      const service = withClosure(skipDistributedMonitorGroup);
      const job = skippedJob();
      delete (job.data as Record<string, unknown>)._groupSkipped;
      job.updateData.mockRejectedValue(new Error('lock lost'));
      expect(await service['processJob'](job as never)).toEqual([]);
      expect(skipDistributedMonitorGroup).toHaveBeenCalledWith(
        'm1',
        'g1',
        false,
      );
      // The in-memory job still carries the flag the final-failure handler reads.
      expect(job.data).toMatchObject({ _groupSkipped: true });
    });

    it('waits out an outage of the database or Redis the same bounded way, instead of using up job attempts', async () => {
      const service = withClosure(
        jest.fn().mockRejectedValue(new Error('redis unavailable')),
      );
      const job = skippedJob();
      await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
        jest.requireActual('bullmq').DelayedError,
      );
      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 't');
      expect(job.data).toMatchObject({ _aggregationBusyRetries: 1 });
    });

    it('still gives up after the cap when the outage lasts', async () => {
      const service = withClosure(
        jest.fn().mockRejectedValue(new Error('database unavailable')),
      );
      const job = skippedJob({ _aggregationBusyRetries: 30 });
      await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
    });

    it('closes the group once when the capacity path has already closed it', async () => {
      const dropStaleRegion = jest.fn().mockResolvedValue(undefined);
      const { service } = setup();
      Object.assign(service['monitorService'], {
        executeMonitor: jest
          .fn()
          .mockRejectedValue(new ExecutionCapacityError('busy')),
        dropStaleRegion,
        lostRegionDecides: jest.fn().mockResolvedValue(false),
      });
      jest
        .spyOn(service as never, 'assertBrowserCapability')
        .mockResolvedValue(undefined as never);
      const job = {
        ...skippedJob({
          expectedLocations: ['local', 'eu'],
          monitorCycle: true,
        }),
      };
      delete (job.data as Record<string, unknown>)._groupSkipped;
      expect(await service['processJob'](job as never)).toEqual([]);
      expect(dropStaleRegion).toHaveBeenCalledTimes(1);
    });
  });

  it('marks the job when the capacity wait is given up', async () => {
    const { service } = setup();
    const updateData = jest.fn().mockResolvedValue(undefined);
    const job = {
      data: { monitorId: 'm1', _capacityDeferrals: 720 },
      token: 't',
      updateData,
      moveToDelayed: jest.fn(),
    };
    await expect(
      service['executeOrDefer'](job as never, () =>
        Promise.reject(new ExecutionCapacityError('busy')),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(updateData).toHaveBeenCalledWith(
      expect.objectContaining({ _capacityGaveUp: true }),
    );
  });

  it('defers a legacy single-queue check too, instead of failing the job', async () => {
    const { service } = setup();
    const executeMonitorWithLocations = jest
      .fn()
      .mockRejectedValue(new ExecutionCapacityError('occupied'));
    Object.assign(service['monitorService'], { executeMonitorWithLocations });
    jest
      .spyOn(service as any, 'assertBrowserCapability')
      .mockResolvedValue(undefined);
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: { type: 'synthetic_test' }, // no executionLocation: legacy job
      token: 'token',
      moveToDelayed,
      updateData: jest.fn().mockResolvedValue(undefined),
    };
    await expect(service['processJob'](job as never)).rejects.toBeInstanceOf(
      jest.requireActual('bullmq').DelayedError,
    );
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
  });

  it('saves legacy single-queue results inside the job and never re-runs a check whose save failed', async () => {
    const { service } = setup();
    const results = [{ monitorId: 'm1', location: 'us-east' }];
    const saveMonitorResults = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('db down'));
    const executeMonitorWithLocations = jest.fn().mockResolvedValue(results);
    Object.assign(service['monitorService'], {
      executeMonitorWithLocations,
      saveMonitorResults,
    });
    jest
      .spyOn(service as any, 'assertBrowserCapability')
      .mockResolvedValue(undefined);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: { type: 'http_request', monitorId: 'm1' },
    };
    await expect(service['processJob'](job as never)).resolves.toBe(results);
    expect(saveMonitorResults).toHaveBeenCalledWith(results, {
      rethrow: true,
      expectedLocations: ['us-east'],
    });
    executeMonitorWithLocations.mockClear();
    const failure = service['processJob'](job as never);
    await expect(failure).rejects.toBeInstanceOf(ResultNotKeptError);
    await expect(failure).rejects.toBeInstanceOf(
      jest.requireActual('bullmq').UnrecoverableError,
    );
    // Executed once; the unrecoverable error stops BullMQ from running the check again.
    expect(executeMonitorWithLocations).toHaveBeenCalledTimes(1);
  });

  it('treats a foreign key violation on a legacy save (monitor purged) as a terminal no-op', async () => {
    const { service } = setup();
    const executeMonitorWithLocations = jest
      .fn()
      .mockResolvedValue([{ monitorId: 'm1' }]);
    Object.assign(service['monitorService'], {
      executeMonitorWithLocations,
      saveMonitorResults: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('fk'), { code: '23503' })),
    });
    jest
      .spyOn(service as any, 'assertBrowserCapability')
      .mockResolvedValue(undefined);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: { type: 'http_request', monitorId: 'm1' },
    };
    await expect(service['processJob'](job as never)).resolves.toEqual([]);
  });

  function setup(location = 'local') {
    const execute = jest.fn().mockRejectedValue(new Error('DB unavailable'));
    const subscriber = Object.assign(new EventEmitter(), {
      status: 'connecting',
      disconnect: jest.fn(),
      subscribe: jest.fn().mockResolvedValue(1),
      unsubscribe: jest.fn().mockResolvedValue(0),
      quit: jest.fn().mockResolvedValue('OK'),
    });
    const heartbeat = { addQueues: jest.fn(), removeQueues: jest.fn() };
    const connection = {
      duplicate: jest.fn().mockReturnValue(subscriber),
      scan: jest.fn().mockResolvedValue(['0', []]),
      quit: jest.fn().mockResolvedValue('OK'),
    };
    const service = new MonitorDynamicWorkerService(
      {} as MonitorService,
      new ConfigService({ WORKER_LOCATION: location }),
      heartbeat as unknown as HeartbeatService,
      {
        db: {
          execute,
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
        },
      } as unknown as DbService,
    );
    service['connection'] = connection as unknown as Redis;
    service['createRedisConnection'] = jest.fn().mockReturnValue(connection);
    return { service, connection, heartbeat, execute, subscriber };
  }

  const originalPoolMax = process.env.DB_POOL_MAX;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DB_POOL_MAX = '10';
  });
  afterEach(() => {
    if (originalPoolMax === undefined) delete process.env.DB_POOL_MAX;
    else process.env.DB_POOL_MAX = originalPoolMax;
    jest.useRealTimers();
  });

  it.each([
    ['1', 1],
    ['2', 1],
    ['3', 1],
    ['10', 8],
    ['30', 10],
  ])('keeps monitor headroom for pool %s', async (pool, concurrency) => {
    const previous = process.env.DB_POOL_MAX;
    process.env.DB_POOL_MAX = pool;
    const { service } = setup('eu');
    try {
      await service['handleQueueRefresh'](
        JSON.stringify({ locationCodes: ['eu'] }),
      );
      expect(Worker).toHaveBeenCalledWith(
        'monitor-eu',
        expect.any(Function),
        expect.objectContaining({ concurrency }),
      );
    } finally {
      if (previous === undefined) delete process.env.DB_POOL_MAX;
      else process.env.DB_POOL_MAX = previous;
      await destroy(service);
    }
  });

  it('allows unrelated regional checks to progress while a slow check is running', async () => {
    const { service } = setup('eu');
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu'] }),
    );
    expect(Worker).toHaveBeenCalledWith(
      'monitor-eu',
      expect.any(Function),
      expect.objectContaining({ concurrency: 8 }),
    );
    let finishSlow: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      finishSlow = resolve;
    });
    const executeMonitor = jest
      .fn()
      .mockImplementation(async (data: MonitorJobDataDto) => {
        if (data.monitorId === 'slow') await slow;
        return { monitorId: data.monitorId, location: 'eu', isUp: true };
      });
    Object.assign(service['monitorService'], {
      executeMonitor,
      saveDistributedMonitorResult: jest.fn().mockResolvedValue(undefined),
    });
    const process = (Worker as unknown as jest.Mock).mock.calls[0][1] as (
      job: Job<MonitorJobDataDto>,
    ) => Promise<unknown>;
    const job = (id: string) =>
      ({
        name: EXECUTE_MONITOR_JOB_NAME,
        data: { monitorId: id, executionLocation: 'eu', type: 'http_request' },
      }) as Job<MonitorJobDataDto>;
    const pending = process(job('slow'));
    try {
      await expect(process(job('fast'))).resolves.toEqual([
        expect.objectContaining({ monitorId: 'fast' }),
      ]);
    } finally {
      finishSlow();
      await pending;
      await destroy(service);
    }
  });

  it('shares one monitor budget across all local queues', async () => {
    const { service } = setup('local');
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu', 'us', 'apac'] }),
    );
    const processors = (Worker as unknown as jest.Mock).mock.calls.map(
      (call) => call[1] as (job: Job<MonitorJobDataDto>) => Promise<unknown>,
    );
    expect(processors).toHaveLength(3);
    let releaseFirst = () => {};
    let releaseRest = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const rest = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    let active = 0;
    let peak = 0;
    const execute = jest.fn(async (job: Job<MonitorJobDataDto>) => {
      peak = Math.max(peak, ++active);
      try {
        await (job.id === '0' ? first : rest);
        return [];
      } finally {
        active--;
      }
    });
    service['processJob'] = execute;
    const pending = Array.from({ length: 9 }, (_, index) =>
      processors[index % 3]({ id: String(index) } as Job<MonitorJobDataDto>),
    );
    try {
      await Promise.resolve();
      expect(execute).toHaveBeenCalledTimes(8);
      releaseFirst();
      await pending[0];
      await Promise.resolve();
      expect(execute).toHaveBeenCalledTimes(9);
      expect(peak).toBe(8);
    } finally {
      releaseFirst();
      releaseRest();
      await Promise.all(pending);
      await destroy(service);
    }
  });

  it.each([new Error('probe failed'), new DelayedError()])(
    'releases the shared permit after %s',
    async (error) => {
      const previous = process.env.DB_POOL_MAX;
      process.env.DB_POOL_MAX = '3';
      const { service } = setup('eu');
      if (previous === undefined) delete process.env.DB_POOL_MAX;
      else process.env.DB_POOL_MAX = previous;
      await service['handleQueueRefresh'](
        JSON.stringify({ locationCodes: ['eu'] }),
      );
      service['processJob'] = jest
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue([]);
      const runJob = (Worker as unknown as jest.Mock).mock.calls[0][1] as (
        job: Job<MonitorJobDataDto>,
      ) => Promise<unknown>;
      try {
        const failed = runJob({} as Job<MonitorJobDataDto>).catch(
          (reason) => reason,
        );
        const next = runJob({} as Job<MonitorJobDataDto>);
        await expect(failed).resolves.toBe(error);
        await expect(next).resolves.toEqual([]);
      } finally {
        await destroy(service);
      }
    },
  );

  it('shares the owned command connection and closes it after workers drain', async () => {
    const { service, connection } = setup();
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu', 'us'] }),
    );
    expect(Worker).toHaveBeenCalledTimes(2);
    for (const call of (Worker as unknown as jest.Mock).mock.calls) {
      expect(call[2].connection).toBe(connection);
    }
    expect(connection.duplicate).not.toHaveBeenCalled();
    const workers = Array.from(service['workers'].values());
    await destroy(service);
    for (const worker of workers) {
      expect(worker.close).toHaveBeenCalledTimes(1);
      expect(
        (worker.close as jest.Mock).mock.invocationCallOrder[0],
      ).toBeLessThan(connection.quit.mock.invocationCallOrder[0]);
    }
    expect(connection.quit).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'starts only its enabled region (enabled=%s)',
    async (enabled) => {
      const { service, heartbeat, execute, subscriber } = setup('eu-central');
      execute.mockResolvedValue(
        enabled
          ? [{ code: 'eu-central' }, { code: 'us-east' }]
          : [{ code: 'us-east' }],
      );
      await service.onModuleInit();
      expect([...service['activeQueueNames']]).toEqual(
        enabled ? ['monitor-eu-central'] : [],
      );
      subscriber.emit('ready');
      await Promise.resolve();
      await service['refreshPromise'];
      expect(subscriber.subscribe).toHaveBeenCalledWith(
        'supercheck:queue-refresh',
      );
      execute.mockResolvedValue(enabled ? [] : [{ code: 'eu-central' }]);
      subscriber.emit(
        'message',
        'supercheck:queue-refresh',
        JSON.stringify({
          locationCodes: enabled ? [] : ['eu-central', 'us-east'],
        }),
      );
      await service['refreshPromise'];
      expect([...service['activeQueueNames']]).toEqual(
        enabled ? [] : ['monitor-eu-central'],
      );
      expect(heartbeat.addQueues).toHaveBeenCalledWith(['monitor-eu-central']);
      await destroy(service);
    },
  );

  it.each([true, false])(
    'recovers a regional startup DB outage (eventually enabled=%s)',
    async (enabled) => {
      jest.useFakeTimers();
      const { service, execute } = setup('eu-central');
      execute.mockRejectedValue(new Error('DB unavailable'));
      await service.onModuleInit();
      expect([...service['activeQueueNames']]).toEqual(['monitor-eu-central']);
      // A prolonged outage must not exhaust recovery retries.
      for (const delay of [30_000, 60_000, 120_000, 240_000]) {
        await jest.advanceTimersByTimeAsync(delay);
      }
      execute.mockResolvedValue(enabled ? [{ code: 'eu-central' }] : []);
      await jest.advanceTimersByTimeAsync(300_000);
      expect([...service['activeQueueNames']]).toEqual(
        enabled ? ['monitor-eu-central'] : [],
      );
      expect(execute).toHaveBeenCalledTimes(6);
      await destroy(service);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('keeps an authoritative disabled set during a later DB outage', async () => {
    const { service, execute } = setup('eu-central');
    execute.mockResolvedValue([]);
    await service.onModuleInit();
    execute.mockRejectedValue(new Error('DB unavailable'));
    await service['handleQueueRefresh']();
    expect(service['workers'].size).toBe(0);
    expect(Worker).not.toHaveBeenCalled();
    await destroy(service);
  });

  it('preserves all active local queues when DB refresh fails', async () => {
    const { service, execute } = setup();
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu', 'us'] }),
    );
    execute.mockRejectedValue(new Error('DB unavailable'));
    await service['handleQueueRefresh']();
    expect([...service['activeQueueNames']]).toEqual([
      'monitor-eu',
      'monitor-us',
    ]);
    expect(Worker).toHaveBeenCalledTimes(2);
    await destroy(service);
  });

  it('uses the enabled DB set for local startup and ignores stale Redis queues', async () => {
    const { service, connection, execute } = setup();
    execute.mockResolvedValue([{ code: 'eu' }, { code: 'us' }]);
    connection.scan.mockResolvedValue(['0', ['bull:monitor-disabled:meta']]);
    await service.onModuleInit();
    expect([...service['activeQueueNames']]).toEqual([
      'monitor-eu',
      'monitor-us',
    ]);
    execute.mockResolvedValue([]);
    await service['handleQueueRefresh']();
    expect(service['workers'].size).toBe(0);
    expect(connection.scan).not.toHaveBeenCalled();
    await destroy(service);
  });

  it.each([true, false])(
    'recovers local startup fallback when DB returns (Redis queues=%s)',
    async (hasRedisQueues) => {
      jest.useFakeTimers();
      const { service, connection, execute } = setup();
      execute.mockRejectedValue(new Error('DB unavailable'));
      connection.scan.mockResolvedValue([
        '0',
        hasRedisQueues
          ? ['bull:monitor-eu:meta', 'bull:monitor-scheduler:meta']
          : [],
      ]);
      await service.onModuleInit();
      expect([...service['activeQueueNames']]).toEqual([
        hasRedisQueues ? 'monitor-eu' : 'monitor-local',
      ]);
      execute.mockResolvedValue([{ code: 'us' }]);
      await jest.advanceTimersByTimeAsync(30_000);
      expect([...service['activeQueueNames']]).toEqual(['monitor-us']);
      await destroy(service);
    },
  );

  it('reconciles a missed refresh only after reconnect subscription is acknowledged', async () => {
    const { service, subscriber, execute } = setup('eu-central');
    execute.mockResolvedValue([{ code: 'eu-central' }]);
    await service.onModuleInit();
    execute.mockResolvedValue([]);
    let acknowledge!: () => void;
    subscriber.subscribe.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        acknowledge = resolve;
      }),
    );
    subscriber.emit('ready');
    await Promise.resolve();
    expect(execute).toHaveBeenCalledTimes(1);
    acknowledge();
    await Promise.resolve();
    await service['refreshPromise'];
    expect(service['workers'].size).toBe(0);
    execute.mockResolvedValue([{ code: 'eu-central' }]);
    subscriber.emit('ready');
    await Promise.resolve();
    await service['refreshPromise'];
    expect([...service['activeQueueNames']]).toEqual(['monitor-eu-central']);
    await destroy(service);
  });

  it('serializes disable/re-enable while unregistering before the old worker drains', async () => {
    const { service, heartbeat, connection } = setup();
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu'] }),
    );
    const worker = service['workers'].get('monitor-eu')!;
    let drain!: () => void;
    let closing!: () => void;
    const closeStarted = new Promise<void>((resolve) => {
      closing = resolve;
    });
    (worker.close as jest.Mock).mockImplementationOnce(() => {
      closing();
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
    });
    const disable = service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: [] }),
    );
    await closeStarted;
    expect(heartbeat.removeQueues).toHaveBeenCalledWith(['monitor-eu']);
    expect(connection.quit).not.toHaveBeenCalled();
    const enable = service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu'] }),
    );
    await Promise.resolve();
    expect(Worker).toHaveBeenCalledTimes(1);
    drain();
    await Promise.all([disable, enable]);
    expect(service['workers'].get('monitor-eu')).not.toBe(worker);
    expect(Worker).toHaveBeenCalledTimes(2);
    expect(worker.close).toHaveBeenCalledTimes(1);
    await destroy(service);
  });

  it('applies a newer notification after an older slow DB discovery', async () => {
    const { service, execute } = setup();
    let discover!: (rows: { code: string }[]) => void;
    execute.mockReturnValueOnce(
      new Promise((resolve) => {
        discover = resolve;
      }),
    );
    const oldRefresh = service['handleQueueRefresh']();
    await Promise.resolve();
    const newRefresh = service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['us'] }),
    );
    discover([{ code: 'eu' }]);
    execute.mockResolvedValue([{ code: 'us' }]);
    await Promise.all([oldRefresh, newRefresh]);
    expect([...service['activeQueueNames']]).toEqual(['monitor-us']);
    await destroy(service);
  });

  it('continues after a failed refresh and rejects malformed location codes', async () => {
    const { service, execute } = setup();
    execute.mockResolvedValue([{ code: 'eu' }]);
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: [42] }),
    );
    expect([...service['activeQueueNames']]).toEqual(['monitor-eu']);
    execute.mockRejectedValue(new Error('DB unavailable'));
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: [42] }),
    );
    expect([...service['activeQueueNames']]).toEqual(['monitor-eu']);
    (Worker as unknown as jest.Mock).mockImplementationOnce(() => {
      throw new Error('worker creation failed');
    });
    await expect(
      service['handleQueueRefresh'](JSON.stringify({ locationCodes: ['us'] })),
    ).rejects.toThrow('worker creation failed');
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['us'] }),
    );
    expect([...service['activeQueueNames']]).toEqual(['monitor-us']);
    await destroy(service);
  });

  it('blocks refresh work and timer rescheduling once shutdown begins', async () => {
    jest.useFakeTimers();
    const { service, execute, connection } = setup('eu-central');
    execute.mockResolvedValue([{ code: 'eu-central' }]);
    await service.onModuleInit();
    const worker = service['workers'].get('monitor-eu-central')!;
    let discover!: (rows: { code: string }[]) => void;
    execute.mockReturnValueOnce(
      new Promise((resolve) => {
        discover = resolve;
      }),
    );
    jest.advanceTimersByTime(30_000);
    await Promise.resolve();
    const shutdown = destroy(service);
    discover([{ code: 'eu-central' }]);
    await shutdown;
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu-central'] }),
    );
    await jest.advanceTimersByTimeAsync(300_000);
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(Worker).toHaveBeenCalledTimes(1);
    expect(service['activeQueueNames'].size).toBe(0);
    expect(connection.quit).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('waits for an in-flight disable drain during shutdown without closing twice', async () => {
    const { service, connection, heartbeat } = setup();
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu'] }),
    );
    const worker = service['workers'].get('monitor-eu')!;
    let drain!: () => void;
    let closing!: () => void;
    const closeStarted = new Promise<void>((resolve) => {
      closing = resolve;
    });
    (worker.close as jest.Mock).mockImplementationOnce(() => {
      closing();
      return new Promise<void>((resolve) => {
        drain = resolve;
      });
    });
    const disable = service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: [] }),
    );
    await closeStarted;
    const shutdown = destroy(service);
    expect(heartbeat.removeQueues).toHaveBeenCalledWith(['monitor-eu']);
    expect(connection.quit).not.toHaveBeenCalled();
    drain();
    await Promise.all([disable, shutdown]);
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(connection.quit).toHaveBeenCalledTimes(1);
  });

  it('disconnects an offline subscriber without waiting for Redis commands during shutdown', async () => {
    const { service, subscriber, execute } = setup('eu-central');
    execute.mockResolvedValue([{ code: 'eu-central' }]);
    await service.onModuleInit();
    subscriber.unsubscribe.mockReturnValue(new Promise(() => {}));
    subscriber.quit.mockReturnValue(new Promise(() => {}));
    await destroy(service);
    expect(subscriber.disconnect).toHaveBeenCalledTimes(1);
    expect(subscriber.unsubscribe).not.toHaveBeenCalled();
    expect(subscriber.quit).not.toHaveBeenCalled();
    expect(service['workers'].size).toBe(0);
  });

  it.each(['local', 'eu-central'])(
    'ignores stale pub/sub snapshots when DB is authoritative (%s)',
    async (location) => {
      const { service, execute } = setup(location);
      execute.mockResolvedValue([{ code: 'eu-central' }]);
      await service.onModuleInit();
      execute.mockResolvedValue([]);
      await service['handleQueueRefresh'](
        JSON.stringify({ locationCodes: ['eu-central', 'us-east'] }),
      );
      expect(service['workers'].size).toBe(0);
      execute.mockResolvedValue([{ code: 'eu-central' }]);
      await service['handleQueueRefresh'](
        JSON.stringify({ locationCodes: [] }),
      );
      expect([...service['activeQueueNames']]).toEqual(['monitor-eu-central']);
      await destroy(service);
    },
  );

  it('does not subscribe a regional worker whose location is disabled', async () => {
    const { service } = setup();
    (service as unknown as { dbService: DbService }).dbService = {
      db: {
        execute: jest.fn().mockResolvedValue([{ code: 'eu-central' }]),
      },
    } as unknown as DbService;
    await expect(service['getQueueNames']('us-east')).resolves.toEqual([]);
  });

  it('keeps a regional worker on its own location when other locations are enabled', async () => {
    const { service, heartbeat } = setup();
    service['workerLocation'] = 'eu-central';
    await service['handleQueueRefresh'](
      JSON.stringify({
        locationCodes: ['eu-central', 'us-east', 'asia-pacific'],
      }),
    );
    expect(Worker).toHaveBeenCalledTimes(1);
    expect(Worker).toHaveBeenCalledWith(
      'monitor-eu-central',
      expect.any(Function),
      expect.any(Object),
    );
    expect(heartbeat.addQueues).toHaveBeenCalledWith(['monitor-eu-central']);
    await destroy(service);
  });

  it('drains queues when an authoritative refresh disables every location', async () => {
    const { service, heartbeat } = setup();
    await service['handleQueueRefresh'](
      JSON.stringify({ locationCodes: ['eu'] }),
    );
    const worker = Array.from(service['workers'].values())[0];
    await service['handleQueueRefresh'](JSON.stringify({ locationCodes: [] }));
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(service['workers'].size).toBe(0);
    expect(heartbeat.removeQueues).toHaveBeenCalledWith(['monitor-eu']);
    await destroy(service);
  });
  it.each(['failed', 'delayed'])(
    'records a distributed terminal result only for state %s',
    async (state) => {
      const save = jest.fn().mockResolvedValue(undefined);
      const findFirst = jest.fn().mockResolvedValue(undefined);
      const service = new MonitorDynamicWorkerService(
        { saveDistributedMonitorResult: save } as unknown as MonitorService,
        new ConfigService(),
        {} as HeartbeatService,
        {
          db: { query: { monitorResults: { findFirst } } },
        } as unknown as DbService,
      );
      const job = {
        data: {
          monitorId: 'monitor-1',
          executionGroupId: 'group-1',
          executionLocation: 'eu',
          expectedLocations: ['eu'],
        },
        opts: { attempts: 3 },
        attemptsMade: 0,
        getState: jest.fn().mockResolvedValue(state),
      } as unknown as Job<MonitorJobDataDto>;
      await service['handleFinalJobFailure'](
        job,
        new Error('stalled recovery exhausted'),
      );
      if (state === 'failed') {
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({
            monitorId: 'monitor-1',
            location: 'eu',
            isUp: false,
          }),
          { executionGroupId: 'group-1', expectedLocations: ['eu'] },
        );
      } else {
        expect(findFirst).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
      }
    },
  );
  it('does not record downtime when a real result could not be saved or kept', async () => {
    const save = jest.fn().mockRejectedValue(new Error('save failed'));
    const skip = jest.fn().mockResolvedValue(undefined);
    const service = new MonitorDynamicWorkerService(
      {
        executeMonitor: jest.fn().mockResolvedValue({
          monitorId: 'monitor-1',
          location: 'eu',
          isUp: true,
        }),
        saveDistributedMonitorResult: save,
        skipDistributedMonitorGroup: skip,
      } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
        },
      } as unknown as DbService,
    );
    jest
      .spyOn(service as never, 'assertBrowserCapability')
      .mockResolvedValue(undefined as never);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: {
        monitorId: 'monitor-1',
        executionGroupId: 'group-1',
        executionLocation: 'eu',
        expectedLocations: ['eu'],
      },
      attemptsMade: 3,
      updateData: jest.fn().mockRejectedValue(new Error('lock lost')),
      getState: jest.fn().mockResolvedValue('failed'),
    };
    const failure = await service['processJob'](job as never).catch(
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(ResultNotKeptError);
    save.mockClear();
    await service['handleFinalJobFailure'](job as never, failure as Error);
    expect(save).not.toHaveBeenCalled();
    expect(skip).toHaveBeenCalledWith('monitor-1', 'group-1', false);
  });
  it('writes no error row when closing the group of a lost result also fails', async () => {
    const save = jest.fn();
    const skip = jest.fn().mockRejectedValue(new Error('db down'));
    const service = new MonitorDynamicWorkerService(
      {
        saveDistributedMonitorResult: save,
        skipDistributedMonitorGroup: skip,
      } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
        },
      } as unknown as DbService,
    );
    const job = {
      data: {
        monitorId: 'monitor-1',
        executionGroupId: 'group-1',
        executionLocation: 'eu',
        expectedLocations: ['eu'],
      },
      attemptsMade: 3,
      updateData: jest.fn().mockRejectedValue(new Error('lock lost')),
      getState: jest.fn().mockResolvedValue('failed'),
    };
    // The failed job cannot be delayed: one close attempt, no updateData or moveToDelayed, and the
    // cycle deadline settles the region.
    await expect(
      service['handleFinalJobFailure'](
        job as never,
        new ResultNotKeptError('lost'),
      ),
    ).resolves.toBeUndefined();
    expect(skip).toHaveBeenCalledTimes(1);
    expect(job.updateData).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it('keeps SQL out of the reason when the result could not be saved', async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    const service = new MonitorDynamicWorkerService(
      { saveDistributedMonitorResult: save } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
        },
      } as unknown as DbService,
    );
    const job = {
      data: {
        monitorId: 'monitor-1',
        executionGroupId: 'group-1',
        executionLocation: 'eu',
        expectedLocations: ['eu'],
      },
      attemptsMade: 3,
      getState: jest.fn().mockResolvedValue('failed'),
    };
    await service['handleFinalJobFailure'](
      job as never,
      new Error('Failed query: insert into "monitor_results"\nparams: x'),
    );
    expect(save.mock.calls[0][0].details.errorMessage).toBe(
      'Worker execution failed after 3 attempt(s): the result could not be saved',
    );
  });
  it('carries the cycle marker into a final failure so it records a hint, never legacy evaluation', async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    const service = new MonitorDynamicWorkerService(
      { saveDistributedMonitorResult: save } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
        },
      } as unknown as DbService,
    );
    const job = {
      data: {
        monitorId: 'monitor-1',
        executionGroupId: 'cycle-1',
        executionLocation: 'eu',
        expectedLocations: ['eu'],
        monitorCycle: true,
      },
      opts: { attempts: 3 },
      attemptsMade: 2,
      processedOn: 1_700_000_000_000,
      getState: jest.fn().mockResolvedValue('failed'),
    } as unknown as Job<MonitorJobDataDto>;
    await service['handleFinalJobFailure'](job, new Error('probe crashed'));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        monitorId: 'monitor-1',
        isUp: false,
        // Marked so the unique index leaves room for a late real result.
        // No start time either: the last attempt's would let this group outrank a newer one.
        details: { workerFailure: true, errorMessage: expect.any(String) },
      }),
      {
        executionGroupId: 'cycle-1',
        expectedLocations: ['eu'],
        monitorCycle: true,
      },
    );
  });
  it('defers aggregation contention without spending a failed attempt', async () => {
    const monitorService = {
      executeMonitor: jest.fn().mockResolvedValue({
        monitorId: 'monitor-1',
        location: 'eu',
        isUp: true,
      }),
      saveDistributedMonitorResult: jest
        .fn()
        .mockRejectedValue(new MonitorAggregationBusyError()),
    };
    const service = new MonitorDynamicWorkerService(
      monitorService as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {} as DbService,
    );
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    const job = {
      name: 'executeMonitorJob',
      data: { monitorId: 'monitor-1', executionLocation: 'eu' },
      token: 'worker-token',
      attemptsMade: 0,
      moveToDelayed,
      updateData: jest.fn().mockResolvedValue(undefined),
    };
    await expect(
      service['processJob'](job as unknown as Job<MonitorJobDataDto>),
    ).rejects.toMatchObject({ name: 'DelayedError' });
    expect(moveToDelayed).toHaveBeenCalledWith(
      expect.any(Number),
      'worker-token',
    );
    expect(job.attemptsMade).toBe(0);
    expect(job.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ aggregationOnly: true }),
    );
  });
  it.each([false, true])(
    'requeues final aggregation contention without another probe (existing=%s)',
    async (existing) => {
      const row = {
        id: 'result',
        monitorId: 'monitor-1',
        location: 'eu',
        status: 'error',
        isUp: false,
        checkedAt: new Date(),
        details: null,
      };
      const findFirst = jest
        .fn()
        .mockResolvedValueOnce(existing ? row : undefined)
        .mockResolvedValue(row);
      const executeMonitor = jest.fn();
      const save = jest
        .fn()
        .mockRejectedValueOnce(new MonitorAggregationBusyError())
        .mockResolvedValue(undefined);
      const service = new MonitorDynamicWorkerService(
        {
          executeMonitor,
          saveDistributedMonitorResult: save,
        } as unknown as MonitorService,
        new ConfigService(),
        {} as HeartbeatService,
        {
          db: { query: { monitorResults: { findFirst } } },
        } as unknown as DbService,
      );
      const job = {
        name: 'executeMonitorJob',
        data: {
          monitorId: 'monitor-1',
          executionGroupId: 'group-1',
          executionLocation: 'eu',
          expectedLocations: ['eu'],
        },
        attemptsMade: 3,
        getState: jest.fn().mockResolvedValue('failed'),
        updateData: jest.fn(),
        retry: jest.fn().mockResolvedValue(undefined),
      };
      job.updateData.mockImplementation(async (data: typeof job.data) => {
        job.data = data;
      });
      await service['handleFinalJobFailure'](
        job as unknown as Job<MonitorJobDataDto>,
        new Error('probe failed'),
      );
      expect(job.updateData).toHaveBeenCalledWith(
        expect.objectContaining({ aggregationOnly: true }),
      );
      expect(job.retry).toHaveBeenCalledWith('failed');
      if (existing)
        expect(save.mock.calls[0][1]).toMatchObject({ persisted: true });
      await service['processJob'](job as unknown as Job<MonitorJobDataDto>);
      expect(executeMonitor).not.toHaveBeenCalled();
      expect(save).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'result' }),
        expect.objectContaining({ persisted: true }),
      );
    },
  );
  it('resumes an aggregation delay from persisted evidence without rerunning the probe', async () => {
    const executeMonitor = jest.fn();
    const save = jest.fn().mockResolvedValue(undefined);
    const row = {
      monitorId: 'monitor-1',
      location: 'eu',
      status: 'up',
      isUp: true,
      checkedAt: new Date(),
      details: null,
      responseTimeMs: 1,
      testExecutionId: null,
      testReportS3Url: null,
    };
    const service = new MonitorDynamicWorkerService(
      {
        executeMonitor,
        saveDistributedMonitorResult: save,
      } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: { findFirst: jest.fn().mockResolvedValue(row) },
          },
        },
      } as unknown as DbService,
    );
    await service['processJob']({
      name: 'executeMonitorJob',
      data: {
        monitorId: 'monitor-1',
        executionLocation: 'eu',
        executionGroupId: 'group-1',
        aggregationOnly: true,
      },
    } as unknown as Job<MonitorJobDataDto>);
    expect(executeMonitor).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ monitorId: 'monitor-1', isUp: true }),
      expect.objectContaining({ persisted: true }),
    );
  });
  it('does not rerun the probe when a redelivered job already saved its result', async () => {
    const executeMonitor = jest.fn();
    const save = jest.fn().mockResolvedValue(undefined);
    const row = {
      monitorId: 'monitor-1',
      location: 'eu',
      status: 'up',
      isUp: true,
      checkedAt: new Date(),
      details: null,
      responseTimeMs: 1,
      testExecutionId: null,
      testReportS3Url: null,
    };
    const service = new MonitorDynamicWorkerService(
      {
        executeMonitor,
        saveDistributedMonitorResult: save,
      } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: { findFirst: jest.fn().mockResolvedValue(row) },
          },
        },
      } as unknown as DbService,
    );
    await service['processJob']({
      name: 'executeMonitorJob',
      data: {
        monitorId: 'monitor-1',
        executionLocation: 'eu',
        executionGroupId: 'group-1',
      },
    } as unknown as Job<MonitorJobDataDto>);
    expect(executeMonitor).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ monitorId: 'monitor-1', isUp: true }),
      expect.objectContaining({ persisted: true }),
    );
  });
});

describe('a completed check whose result failed to save', () => {
  const result = {
    monitorId: 'monitor-1',
    location: 'eu',
    status: 'down',
    isUp: false,
    checkedAt: new Date('2026-10-29T00:00:00Z'),
  };
  function build(save: jest.Mock, executeMonitor = jest.fn()) {
    const service = new MonitorDynamicWorkerService(
      {
        executeMonitor,
        saveDistributedMonitorResult: save,
      } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
        },
      } as unknown as DbService,
    );
    jest
      .spyOn(service as any, 'assertBrowserCapability')
      .mockResolvedValue(undefined);
    return service;
  }

  it('keeps the result on the job so the retry saves it without rerunning the check', async () => {
    const save = jest.fn().mockRejectedValueOnce(new Error('db down'));
    const executeMonitor = jest.fn().mockResolvedValue(result);
    const service = build(save, executeMonitor);
    const updateData = jest.fn().mockResolvedValue(undefined);
    const job = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: {
        monitorId: 'monitor-1',
        executionLocation: 'eu',
        executionGroupId: 'g',
      },
      updateData,
    };
    await expect(service['processJob'](job as never)).rejects.toThrow(
      'db down',
    );
    const kept = updateData.mock.calls[0][0];
    expect(kept).toMatchObject({
      aggregationOnly: true,
      _pendingResult: result,
    });

    // BullMQ stores job data as JSON, so the retry sees a string date.
    job.data = JSON.parse(JSON.stringify(kept));
    save.mockResolvedValue(undefined);
    await service['processJob'](job as never);
    expect(executeMonitor).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'down', checkedAt: result.checkedAt }),
      expect.not.objectContaining({ persisted: true }),
    );
  });

  it('fails for good, without a rerun, when a failed save cannot be retried from a kept result', async () => {
    const save = jest.fn().mockRejectedValue(new Error('db down'));
    const executeMonitor = jest.fn().mockResolvedValue(result);
    const service = build(save, executeMonitor);
    // No group id: a retry could not see an inserted row, so nothing is kept.
    const noGroup = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: { monitorId: 'monitor-1', executionLocation: 'eu' },
      updateData: jest.fn(),
    };
    await expect(
      service['processJob'](noGroup as never),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(noGroup.updateData).not.toHaveBeenCalled();
    // A group id, but the result cannot be stored on the job.
    const unstorable = {
      name: EXECUTE_MONITOR_JOB_NAME,
      data: {
        monitorId: 'monitor-1',
        executionLocation: 'eu',
        executionGroupId: 'g',
      },
      updateData: jest.fn().mockRejectedValue(new Error('redis down')),
    };
    await expect(
      service['processJob'](unstorable as never),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(executeMonitor).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['up', true],
    ['down', false],
  ])(
    'when a stored %s result itself cannot be saved, %s',
    async (_label, isUp) => {
      const save = jest
        .fn()
        .mockRejectedValueOnce(new Error('value too long'))
        .mockResolvedValue(undefined);
      const service = build(save);
      const skip = jest.fn().mockResolvedValue(undefined);
      (service['monitorService'] as any).skipDistributedMonitorGroup = skip;
      const data = JSON.parse(
        JSON.stringify({
          monitorId: 'monitor-1',
          executionLocation: 'eu',
          executionGroupId: 'g',
          aggregationOnly: true,
          _pendingResult: { ...result, isUp, status: isUp ? 'up' : 'down' },
        }),
      );
      await service['handleFinalJobFailure'](
        {
          data,
          attemptsMade: 3,
          getState: jest.fn().mockResolvedValue('failed'),
          updateData: jest.fn().mockResolvedValue(undefined),
        } as never,
        new Error('value too long'),
      );
      if (isUp) {
        // An error row would record a successful check as downtime.
        expect(save).toHaveBeenCalledTimes(1);
        expect(skip).toHaveBeenCalledWith('monitor-1', 'g', false);
      } else {
        // An observed outage is still recorded, as an error row.
        expect(skip).not.toHaveBeenCalled();
        expect(save).toHaveBeenLastCalledWith(
          expect.objectContaining({ status: 'error' }),
          expect.anything(),
        );
      }
    },
  );

  it('finishes from the stored row, not an error row, when the save inserted before throwing', async () => {
    const save = jest
      .fn()
      .mockRejectedValueOnce(new Error('aggregation failed'))
      .mockResolvedValue(undefined);
    const service = build(save);
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ id: 'row' });
    (service['dbService'] as any).db.query.monitorResults.findFirst = findFirst;
    const data = JSON.parse(
      JSON.stringify({
        monitorId: 'monitor-1',
        executionLocation: 'eu',
        executionGroupId: 'g',
        aggregationOnly: true,
        _pendingResult: result,
      }),
    );
    await service['handleFinalJobFailure'](
      {
        data,
        attemptsMade: 3,
        getState: jest.fn().mockResolvedValue('failed'),
      } as never,
      new Error('aggregation failed'),
    );
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'down' }),
      expect.objectContaining({ persisted: true }),
    );
    expect(save).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error' }),
      expect.anything(),
    );
  });

  it('does not keep a result for a job without a group, whose retry could not see a saved row', async () => {
    const save = jest.fn().mockRejectedValueOnce(new Error('db down'));
    const service = build(save, jest.fn().mockResolvedValue(result));
    const updateData = jest.fn().mockResolvedValue(undefined);
    await expect(
      service['processJob']({
        name: EXECUTE_MONITOR_JOB_NAME,
        data: { monitorId: 'monitor-1', executionLocation: 'eu' },
        updateData,
      } as never),
    ).rejects.toThrow('db down');
    expect(updateData).not.toHaveBeenCalled();
  });

  it('records the real outcome, not a synthetic error, once save retries run out', async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    const service = build(save);
    const data = JSON.parse(
      JSON.stringify({
        monitorId: 'monitor-1',
        executionLocation: 'eu',
        executionGroupId: 'g',
        aggregationOnly: true,
        _pendingResult: { ...result, status: 'up', isUp: true },
      }),
    );
    await service['handleFinalJobFailure'](
      {
        data,
        attemptsMade: 3,
        getState: jest.fn().mockResolvedValue('failed'),
      } as never,
      new Error('db down'),
    );
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'up', isUp: true }),
      expect.anything(),
    );
  });
});

describe('MonitorDynamicWorkerService workload gating and backstops', () => {
  const originalQueues = process.env.WORKER_QUEUES;
  beforeEach(() => resetWorkerQueuesForTests());
  afterEach(() => {
    if (originalQueues === undefined) delete process.env.WORKER_QUEUES;
    else process.env.WORKER_QUEUES = originalQueues;
    clearLocationCapabilityCache();
    resetWorkerQueuesForTests();
  });

  function build(execute: jest.Mock, saved?: object) {
    const executeMonitor = jest.fn().mockResolvedValue({
      monitorId: 'monitor-1',
      location: 'us-east',
      status: 'up',
      isUp: true,
      checkedAt: new Date(),
    });
    const save = jest.fn().mockResolvedValue(undefined);
    const service = new MonitorDynamicWorkerService(
      {
        executeMonitor,
        saveDistributedMonitorResult: save,
      } as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          execute,
          query: {
            monitorResults: { findFirst: jest.fn().mockResolvedValue(saved) },
          },
        },
      } as unknown as DbService,
    );
    return { service, executeMonitor, save };
  }

  const job = (type: string, extra: object = {}) =>
    ({
      name: 'executeMonitorJob',
      data: {
        monitorId: 'monitor-1',
        type,
        executionLocation: 'us-east',
        executionGroupId: 'group-1',
        expectedLocations: ['us-east'],
        ...extra,
      },
    }) as unknown as Job<MonitorJobDataDto>;

  it('fails a synthetic job permanently when the location lost browser capability', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue([{ supports_browser: false, supports_k6: false }]);
    const { service, executeMonitor } = build(execute);
    await expect(
      service['processJob'](job('synthetic_test')),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(executeMonitor).not.toHaveBeenCalled();
  });

  it('runs a synthetic job when the location supports browser', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue([{ supports_browser: true, supports_k6: false }]);
    const { service, executeMonitor } = build(execute);
    await service['processJob'](job('synthetic_test'));
    expect(executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('never checks capability for HTTP monitors', async () => {
    const execute = jest.fn();
    const { service, executeMonitor } = build(execute);
    await service['processJob'](job('website'));
    expect(execute).not.toHaveBeenCalled();
    expect(executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('treats a capability lookup failure as retryable, not as allowed', async () => {
    const execute = jest.fn().mockRejectedValue(new Error('db down'));
    const { service, executeMonitor } = build(execute);
    const error = await service['processJob'](job('synthetic_test')).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(executeMonitor).not.toHaveBeenCalled();
  });

  it('lets an aggregation retry finish even after capability is revoked', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue([{ supports_browser: false, supports_k6: false }]);
    const saved = {
      monitorId: 'monitor-1',
      location: 'us-east',
      status: 'up',
      isUp: true,
      checkedAt: new Date(),
      details: null,
      responseTimeMs: 1,
      testExecutionId: null,
      testReportS3Url: null,
    };
    const { service, executeMonitor, save } = build(execute, saved);
    await service['processJob'](
      job('synthetic_test', { aggregationOnly: true }),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(executeMonitor).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ persisted: true }),
    );
  });

  it('starts no monitor consumers when WORKER_QUEUES excludes monitor', async () => {
    process.env.WORKER_QUEUES = 'k6';
    const execute = jest.fn();
    const { service } = build(execute);
    service['createRedisConnection'] = jest.fn();
    await service.onModuleInit();
    expect(service['createRedisConnection']).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('MonitorDynamicWorkerService stale scheduled checks', () => {
  const build = () => {
    const monitorService = {
      executeMonitor: jest.fn().mockResolvedValue({
        monitorId: 'monitor-1',
        location: 'eu',
        isUp: true,
      }),
      executeMonitorWithLocations: jest.fn().mockResolvedValue([]),
      saveDistributedMonitorResult: jest.fn().mockResolvedValue(undefined),
      saveMonitorResults: jest.fn().mockResolvedValue(undefined),
      skipDistributedMonitorGroup: jest.fn().mockResolvedValue(undefined),
      dropStaleRegion: jest.fn().mockResolvedValue(undefined),
      abortMonitorCycle: jest.fn().mockResolvedValue(undefined),
    };
    const service = new MonitorDynamicWorkerService(
      monitorService as unknown as MonitorService,
      new ConfigService(),
      {} as HeartbeatService,
      {
        db: {
          execute: jest
            .fn()
            .mockResolvedValue([
              { supports_browser: true, supports_k6: false },
            ]),
          query: {
            monitorResults: {
              findFirst: jest.fn().mockResolvedValue(undefined),
            },
          },
          // Cycle lookup selects `status`, newer-result lookup selects `id`. By default there is no cycle row and a
          // later check already superseded a stale one.
          select: (fields: Record<string, unknown>) => ({
            from: () => ({
              where: (cond: SQL) => ({
                limit: () => {
                  if ('status' in fields) return cycleRow();
                  newerWhere.push(cond);
                  return newerResult();
                },
              }),
            }),
          }),
        },
      } as unknown as DbService,
    );
    return { monitorService, service };
  };
  let newerResult: () => Promise<unknown[]>;
  let cycleRow: () => Promise<unknown[]>;
  let newerWhere: SQL[];
  beforeEach(() => {
    newerResult = () => Promise.resolve([{ id: 'newer' }]);
    cycleRow = () => Promise.resolve([]);
    newerWhere = [];
  });
  const sqlOf = (cond: SQL) => new PgDialect().sqlToQuery(cond);
  const jobOf = (
    over: Record<string, unknown> = {},
    data: Record<string, unknown> = {},
  ) => ({
    name: 'executeMonitorJob',
    timestamp: Date.now() - 10 * 60_000,
    attemptsStarted: 1,
    attemptsMade: 0,
    data: {
      monitorId: 'monitor-1',
      executionGroupId: 'group-1',
      executionLocation: 'eu',
      expectedLocations: ['eu', 'us'],
      frequencyMinutes: 1,
      scheduledCheck: true,
      ...data,
    },
    updateData: jest.fn().mockResolvedValue(undefined),
    ...over,
  });
  const run = (service: MonitorDynamicWorkerService, job: unknown) =>
    service['processJob'](job as Job<MonitorJobDataDto>);

  it.each([false, true])(
    'drops the stale region from its group without a result or an abort (cycle=%s)',
    async (monitorCycle) => {
      const { monitorService, service } = build();
      const job = jobOf({}, monitorCycle ? { monitorCycle: true } : {});
      await expect(run(service, job)).resolves.toEqual([]);
      expect(monitorService.executeMonitor).not.toHaveBeenCalled();
      expect(
        monitorService.saveDistributedMonitorResult,
      ).not.toHaveBeenCalled();
      expect(monitorService.skipDistributedMonitorGroup).not.toHaveBeenCalled();
      expect(monitorService.dropStaleRegion).toHaveBeenCalledWith(
        'monitor-1',
        'group-1',
        'eu',
        monitorCycle,
        ['eu', 'us'],
      );
      expect(job.updateData).toHaveBeenCalledWith(
        expect.objectContaining({ _regionDropped: true }),
      );
    },
  );

  it('finishes a delayed drop on restart without re-checking staleness or aborting', async () => {
    const { monitorService, service } = build();
    await run(service, jobOf({ attemptsStarted: 2 }, { _regionDropped: true }));
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
    expect(monitorService.skipDistributedMonitorGroup).not.toHaveBeenCalled();
    expect(monitorService.executeMonitor).not.toHaveBeenCalled();
  });

  it('keeps the exact bound running and skips just over it', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { monitorService, service } = build();
      await run(service, jobOf({ timestamp: now - 3 * 60_000 }));
      expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
      await run(service, jobOf({ timestamp: now - 3 * 60_000 - 1 }));
      expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
      expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('skips a cycle check inside its bound once the cycle already settled, and not while it is open', async () => {
    const { monitorService, service } = build();
    const select = (status: string) => ({
      select: () => ({
        from: () => ({
          where: () => ({ limit: () => Promise.resolve([{ status }]) }),
        }),
      }),
    });
    const db = (service as unknown as { dbService: { db: object } }).dbService;
    const aged = { timestamp: Date.now() - 4 * 60_000 };
    const data = { frequencyMinutes: 5, monitorCycle: true };
    Object.assign(db.db, select('open'));
    await run(service, jobOf(aged, data));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    Object.assign(db.db, select('closed'));
    await run(service, jobOf(aged, data));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
  });

  it('settles a young cycle job whose short deadline already passed', async () => {
    const { monitorService, service } = build();
    const db = (service as unknown as { dbService: { db: object } }).dbService;
    Object.assign(db.db, {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve([{ status: 'closed' }]),
          }),
        }),
      }),
    });
    await run(
      service,
      jobOf({ timestamp: Date.now() - 2 * 60_000 }, { monitorCycle: true }),
    );
    expect(monitorService.executeMonitor).not.toHaveBeenCalled();
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
  });

  it('reports a burst of stale skips as one warning even when no further job arrives', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { service } = build();
      const warn = jest
        .spyOn(
          (service as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      for (let i = 0; i < 3; i++)
        await run(service, jobOf({ timestamp: Date.now() - 10 * 60_000 }));
      expect(warn).not.toHaveBeenCalled();
      jest.advanceTimersByTime(60_000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect((warn.mock.calls[0] as unknown[])[0]).toMatch(
        /^3 stale monitor checks skipped/,
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not abort a cycle for a dropped region whose job has not failed for good', async () => {
    const { monitorService, service } = build();
    const job = jobOf(
      {
        getState: jest.fn().mockResolvedValue('delayed'),
        attemptsMade: 3,
      },
      { _regionDropped: true, monitorCycle: true },
    );
    await service['handleFinalJobFailure'](
      job as unknown as Job<MonitorJobDataDto>,
      new Error('closure busy'),
    );
    expect(monitorService.abortMonitorCycle).not.toHaveBeenCalled();
  });

  it('falls back to the 3 minute floor when frequencyMinutes is missing', async () => {
    const { monitorService, service } = build();
    await run(
      service,
      jobOf(
        { timestamp: Date.now() - 2 * 60_000 },
        { frequencyMinutes: undefined },
      ),
    );
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    await run(
      service,
      jobOf(
        { timestamp: Date.now() - 4 * 60_000 },
        { frequencyMinutes: undefined },
      ),
    );
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
  });

  it('bases a synthetic monitor bound on the 5 minute scheduling minimum, not a stored 1 minute', async () => {
    const { monitorService, service } = build();
    const synthetic = { type: 'synthetic_test', frequencyMinutes: 1 };
    // 10 min old: stale for a 1 min monitor (3 min floor) but within 3 x 5 = 15 min for synthetic.
    await run(service, jobOf({}, synthetic));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    await run(
      service,
      jobOf({ timestamp: Date.now() - 16 * 60_000 }, synthetic),
    );
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
  });

  it('skips a stale legacy single-queue check without recording anything', async () => {
    const { monitorService, service } = build();
    const job = jobOf(
      {},
      { executionLocation: undefined, executionGroupId: undefined },
    );
    await expect(run(service, job)).resolves.toEqual([]);
    expect(monitorService.executeMonitorWithLocations).not.toHaveBeenCalled();
    expect(monitorService.saveMonitorResults).not.toHaveBeenCalled();
    expect(monitorService.skipDistributedMonitorGroup).not.toHaveBeenCalled();
  });

  it('runs a stale check late when no newer result superseded it, so a backlog never freezes the monitor', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    await run(service, jobOf());
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    expect(monitorService.dropStaleRegion).not.toHaveBeenCalled();
  });

  it('releases the late-run claim when the winning job runs no check, so the next stale job still can', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    const held = new Map<string, string>();
    const set = jest.fn((key: string, value: string) =>
      Promise.resolve(held.has(key) ? null : (held.set(key, value), 'OK')),
    );
    const evalScript = jest.fn(
      (_script: string, _keys: number, key: string, value: string) =>
        Promise.resolve(held.get(key) === value && held.delete(key) ? 1 : 0),
    );
    service['connection'] = { status: 'ready', set, eval: evalScript } as never;
    // The winner's monitor lookup fails, so it deliberately runs no check.
    monitorService.executeMonitor.mockResolvedValueOnce(null);
    await run(service, jobOf({ id: 'first' }));
    expect(evalScript).toHaveBeenCalledWith(
      expect.any(String),
      1,
      'monitor:late-run:monitor-1:eu',
      'first',
    );
    await run(service, jobOf({ id: 'second' }));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(2);
    expect(monitorService.dropStaleRegion).not.toHaveBeenCalled();
  });

  it('runs only one of many concurrent stale checks for a monitor and region after a backlog (12 Dec: 11 ran at once)', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    const held = new Set<string>();
    const set = jest.fn((key: string) =>
      Promise.resolve(held.has(key) ? null : (held.add(key), 'OK')),
    );
    service['connection'] = { status: 'ready', set } as never;
    const jobs = Array.from({ length: 11 }, (_, i) => jobOf({ id: `j${i}` }));
    await Promise.all(jobs.map((job) => run(service, job)));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(10);
    expect(set).toHaveBeenCalledWith(
      'monitor:late-run:monitor-1:eu',
      'j0',
      'PX',
      expect.any(Number),
      'NX',
    );
    // Another region of the same monitor drains its own backlog independently.
    await run(service, jobOf({ id: 'us' }, { executionLocation: 'us' }));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(2);
  });

  it('still runs a stale check when the late-run claim errors, so a Redis problem never silences a monitor', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    service['connection'] = {
      status: 'ready',
      set: jest.fn().mockRejectedValue(new Error('READONLY')),
    } as never;
    await run(service, jobOf());
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('runs a stale check when Redis is not connected instead of waiting for a queued command', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    // ioredis queues commands while disconnected (maxRetriesPerRequest: null), so this SET never settles: awaiting it
    // would hold the check (and one of the shared monitor slots) for the whole outage instead of failing open.
    service['connection'] = {
      status: 'reconnecting',
      set: jest.fn(() => new Promise(() => {})),
    } as never;
    const outcome = await Promise.race([
      run(service, jobOf()).then(() => 'ran'),
      new Promise((resolve) => setTimeout(() => resolve('waited'), 100)),
    ]);
    expect(outcome).toBe('ran');
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('runs a stale check when the claim never answers on a ready connection (half-open socket)', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    service['connection'] = {
      status: 'ready',
      set: jest.fn(() => new Promise(() => {})),
    } as never;
    (
      service as unknown as { lateRunClaimTimeoutMs: number }
    ).lateRunClaimTimeoutMs = 10;
    const outcome = await Promise.race([
      run(service, jobOf()).then(() => 'ran'),
      new Promise((resolve) => setTimeout(() => resolve('waited'), 500)),
    ]);
    expect(outcome).toBe('ran');
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('runs a stale check when the newer-result lookup fails', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.reject(new Error('db down'));
    await run(service, jobOf());
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('never claims for a fresh check, so a live claim cannot hold back a scheduled one', async () => {
    const { monitorService, service } = build();
    const set = jest.fn().mockResolvedValue(null);
    service['connection'] = { status: 'ready', set } as never;
    await run(service, jobOf({ timestamp: Date.now() - 60_000 }));
    expect(set).not.toHaveBeenCalled();
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('does not spend the region late-run slot on a check a newer result already superseded', async () => {
    const { monitorService, service } = build();
    const set = jest.fn().mockResolvedValue('OK');
    service['connection'] = { status: 'ready', set } as never;
    await run(service, jobOf());
    expect(set).not.toHaveBeenCalled();
    expect(monitorService.executeMonitor).not.toHaveBeenCalled();
  });

  it('does not spend the region late-run slot on a cycle that already settled', async () => {
    const { monitorService, service } = build();
    cycleRow = () => Promise.resolve([{ status: 'closed' }]);
    newerResult = () => Promise.resolve([]);
    const set = jest.fn().mockResolvedValue('OK');
    service['connection'] = { status: 'ready', set } as never;
    await run(service, jobOf({}, { monitorCycle: true }));
    expect(set).not.toHaveBeenCalled();
    expect(monitorService.executeMonitor).not.toHaveBeenCalled();
  });

  it('claims per monitor and region: two monitors in two regions never share one slot', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    const set = jest.fn().mockResolvedValue('OK');
    service['connection'] = { status: 'ready', set } as never;
    for (const monitorId of ['m-one', 'm-two'])
      for (const executionLocation of ['eu', 'us'])
        await run(
          service,
          jobOf(
            { id: `${monitorId}-${executionLocation}` },
            { monitorId, executionLocation },
          ),
        );
    expect(set.mock.calls.map((call) => call[0])).toEqual([
      'monitor:late-run:m-one:eu',
      'monitor:late-run:m-one:us',
      'monitor:late-run:m-two:eu',
      'monitor:late-run:m-two:us',
    ]);
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(4);
  });

  it('scales the claim with the check interval: 3 minutes for a 1 minute monitor, 3 days for a 24 hour one', async () => {
    const { service } = build();
    newerResult = () => Promise.resolve([]);
    const set = jest.fn().mockResolvedValue('OK');
    service['connection'] = { status: 'ready', set } as never;
    await run(
      service,
      jobOf({ timestamp: Date.now() - 4 * 60_000 }, { frequencyMinutes: 1 }),
    );
    expect(set).toHaveBeenLastCalledWith(
      'monitor:late-run:monitor-1:eu',
      '1',
      'PX',
      3 * 60_000,
      'NX',
    );
    await run(
      service,
      jobOf(
        { timestamp: Date.now() - 4 * 24 * 60 * 60_000 },
        { frequencyMinutes: 24 * 60 },
      ),
    );
    expect(set).toHaveBeenLastCalledWith(
      'monitor:late-run:monitor-1:eu',
      '1',
      'PX',
      3 * 24 * 60 * 60_000,
      'NX',
    );
  });

  it('claims for a job without an id instead of throwing', async () => {
    const { monitorService, service } = build();
    newerResult = () => Promise.resolve([]);
    const set = jest.fn().mockResolvedValue('OK');
    service['connection'] = { status: 'ready', set } as never;
    await run(service, jobOf({ id: undefined }));
    expect(set).toHaveBeenCalledWith(
      'monitor:late-run:monitor-1:eu',
      '1',
      'PX',
      expect.any(Number),
      'NX',
    );
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('settles a closed young cycle quietly, without counting it as a stale skip', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { monitorService, service } = build();
      cycleRow = () => Promise.resolve([{ status: 'closed' }]);
      const logger = (
        service as unknown as {
          logger: { warn: () => void; debug: () => void };
        }
      ).logger;
      const warn = jest
        .spyOn(logger, 'warn')
        .mockImplementation(() => undefined);
      const debug = jest
        .spyOn(logger, 'debug')
        .mockImplementation(() => undefined);
      await run(
        service,
        jobOf({ timestamp: Date.now() - 2 * 60_000 }, { monitorCycle: true }),
      );
      jest.advanceTimersByTime(60_000);
      expect(monitorService.executeMonitor).not.toHaveBeenCalled();
      expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledWith(
        expect.stringMatching(/already closed/),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips a past-bound check whose cycle is closed even with no newer real result (closure wrote the outcome)', async () => {
    const { monitorService, service } = build();
    cycleRow = () => Promise.resolve([{ status: 'closed' }]);
    newerResult = () => Promise.resolve([]);
    await run(service, jobOf({}, { monitorCycle: true }));
    expect(monitorService.executeMonitor).not.toHaveBeenCalled();
    expect(monitorService.dropStaleRegion).toHaveBeenCalledTimes(1);
  });

  it('looks for a newer real result after enqueue in the job region only, any region for a legacy job', async () => {
    const { service } = build();
    const job = jobOf();
    await run(service, job);
    const located = sqlOf(newerWhere[0]);
    expect(located.sql).toMatch(/"checked_at" > \$\d/);
    expect(located.sql).toMatch(/"location" = \$\d/);
    expect(located.sql).toMatch(/'synthetic' is distinct from 'true'/);
    expect(located.params).toEqual(
      expect.arrayContaining([
        'monitor-1',
        'eu',
        new Date(job.timestamp).toISOString(),
      ]),
    );

    await run(
      service,
      jobOf({}, { executionLocation: undefined, executionGroupId: undefined }),
    );
    expect(sqlOf(newerWhere[1]).sql).not.toMatch(/"location"/);
  });

  it('treats a failed cycle lookup as an open cycle: a young check runs', async () => {
    const { monitorService, service } = build();
    cycleRow = () => Promise.reject(new Error('db down'));
    await run(
      service,
      jobOf({ timestamp: Date.now() - 2 * 60_000 }, { monitorCycle: true }),
    );
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('runs a fresh scheduled check', async () => {
    const { monitorService, service } = build();
    await run(service, jobOf({ timestamp: Date.now() - 60_000 }));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
    expect(monitorService.skipDistributedMonitorGroup).not.toHaveBeenCalled();
  });

  it('scales the bound with frequency: 3 x 5 min keeps a 10 min old check', async () => {
    const { monitorService, service } = build();
    await run(service, jobOf({}, { frequencyMinutes: 5 }));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('never skips a manual run, even when old', async () => {
    const { monitorService, service } = build();
    await run(service, jobOf({}, { scheduledCheck: undefined }));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });

  it('never skips a retry or a deferred restart of a job that already started', async () => {
    const { monitorService, service } = build();
    await run(service, jobOf({ attemptsStarted: 2 }));
    expect(monitorService.executeMonitor).toHaveBeenCalledTimes(1);
  });
});
