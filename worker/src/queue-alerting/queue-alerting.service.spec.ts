/**
 * Queue alerting is the only thing watching queue health in production. These
 * tests pin the threshold boundaries, alert de-duplication/cooldown, resolution
 * and notification delivery that determine whether an operator is paged once,
 * repeatedly, or not at all.
 *
 * Private members are exercised directly: the thresholds are pure functions of
 * a metrics snapshot, and driving them through a real BullMQ/Redis/interval loop
 * would test the libraries instead.
 */
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import {
  QueueAlertingService,
  finishedInWindow,
  stallLimitMs,
} from './queue-alerting.service';
import type { QueueMetrics } from './queue-alerting.types';

jest.mock('bullmq', () => ({ Queue: jest.fn() }));

jest.mock('ioredis', () => ({
  Redis: jest.fn(),
}));

jest.mock('../common/utils/retry.util', () => ({
  // Retry semantics live in retry.util.spec.ts; here one attempt keeps the
  // failure-path assertions fast and deterministic.
  executeWithRetry: (operation: () => Promise<unknown>) => operation(),
}));

const QueueMock = Queue as unknown as jest.Mock;
const RedisMock = Redis as unknown as jest.Mock;

type Internals = Record<string, (...args: never[]) => unknown>;

const MINUTE = 60_000;
// Middle of a minute, so minute-bucket maths never straddles a boundary.
const NOW = Date.UTC(2026, 0, 1, 12, 0, 30);

const NO_METRICS = {
  meta: { count: 0, prevTS: 0, prevCount: 0 },
  data: [],
  count: 0,
};

/**
 * Mirrors BullMQ getMetrics(): `data` is newest first and sliced with LRANGE
 * semantics (inclusive end, -1 = last), `prevTS` is the minute of the newest
 * push and `pending` jobs finished in that minute after it.
 */
function bullMetrics(data: number[], { staleMinutes = 0, pending = 0 } = {}) {
  const prevCount = data.reduce((sum, n) => sum + n, 0);
  return (start = 0, end = -1) => ({
    meta: {
      count: prevCount + pending,
      prevTS: NOW - staleMinutes * MINUTE,
      prevCount,
    },
    data: data.slice(start, end === -1 ? undefined : end + 1),
    count: data.length,
  });
}

/**
 * Port of BullMQ 5.x collectMetrics.lua (run by moveToFinished on every
 * finished job), so finishedInWindow is checked against what BullMQ writes
 * rather than against this file's own model of it.
 */
function collectMetrics(finishTimes: number[], maxDataPoints = 60) {
  const meta = { count: 0, prevTS: 0, prevCount: 0 };
  let list: number[] = [];
  for (const timestamp of finishTimes) {
    const count = meta.count; // HINCRBY count 1, minus 1
    meta.count += 1;
    if (!meta.prevTS) {
      meta.prevTS = timestamp;
      meta.prevCount = 0;
      continue;
    }
    const n = Math.min(
      Math.floor(timestamp / MINUTE) - Math.floor(meta.prevTS / MINUTE),
      maxDataPoints,
    );
    if (n > 0) {
      // LPUSH delta, 0, 0, ...: the zeros end up nearest the head.
      const points = [count - meta.prevCount, ...Array<number>(n - 1).fill(0)];
      list = [...points.reverse(), ...list].slice(0, maxDataPoints);
      meta.prevCount = count;
      meta.prevTS = timestamp;
    }
  }
  return (start = 0, end = -1) => ({
    meta: { ...meta },
    data: list.slice(start, end === -1 ? undefined : end + 1),
    count: list.length,
  });
}

/** Finish times `count` jobs spread across the minute `minutesAgo` before NOW. */
function finishedAt(minutesAgo: number, count: number, now = NOW) {
  const minuteStart = Math.floor(now / MINUTE) * MINUTE - minutesAgo * MINUTE;
  return Array.from({ length: count }, (_, i) => minuteStart + i * 100);
}

function metricsQueue(
  completed: ReturnType<typeof bullMetrics> | null,
  failed: ReturnType<typeof bullMetrics> | null,
  counts: Record<string, number> = {},
): Queue {
  return {
    getJobCounts: jest.fn().mockResolvedValue(counts),
    isPaused: jest.fn().mockResolvedValue(false),
    getJobs: jest.fn().mockResolvedValue([]),
    toKey: (type: string) => `bull:playwright-global:${type}`,
    getMetrics: jest.fn(
      (type: 'completed' | 'failed', start?: number, end?: number) => {
        const source = type === 'completed' ? completed : failed;
        return Promise.resolve(source ? source(start, end) : NO_METRICS);
      },
    ),
  } as unknown as Queue;
}

function metrics(overrides: Partial<QueueMetrics> = {}): QueueMetrics {
  return {
    name: 'playwright-global',
    waiting: 0,
    active: 0,
    completed: 0,
    failed: 0,
    delayed: 0,
    paused: 0,
    waitingChildren: 0,
    oldestJobTimestamp: null,
    averageProcessingTime: null,
    failureRate: 0,
    oldestActiveStartedAt: null,
    stalledActiveJobs: 0,
    timestamp: new Date(),
    ...overrides,
  };
}

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

describe('QueueAlertingService', () => {
  let queueInstances: Map<
    string,
    { name: string; close: jest.Mock; on: jest.Mock }
  >;
  let duplicates: Array<{
    on: jest.Mock;
    quit: jest.Mock;
    disconnect: jest.Mock;
  }>;
  let redisClient: Record<string, jest.Mock>;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  function createService(values: Record<string, string> = {}) {
    const service = new QueueAlertingService(createConfig(values));
    service['redisClient'] = redisClient as unknown as Redis;
    return service;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    queueInstances = new Map();
    duplicates = [];
    redisClient = {
      on: jest.fn(),
      ping: jest.fn().mockResolvedValue('PONG'),
      scan: jest.fn().mockResolvedValue(['0', []]),
      zrange: jest.fn().mockResolvedValue([]),
      quit: jest.fn().mockResolvedValue('OK'),
      duplicate: jest.fn(() => {
        const connection = {
          on: jest.fn(),
          quit: jest.fn().mockResolvedValue('OK'),
          disconnect: jest.fn(),
        };
        duplicates.push(connection);
        return connection;
      }),
    };
    RedisMock.mockImplementation(() => redisClient);
    QueueMock.mockImplementation((name: string) => {
      const instance = {
        name,
        on: jest.fn(),
        getJobCounts: jest.fn().mockResolvedValue({}),
        isPaused: jest.fn().mockResolvedValue(false),
        getJobs: jest.fn().mockResolvedValue([]),
        toKey: (type: string) => `bull:${name}:${type}`,
        getMetrics: jest.fn().mockResolvedValue(NO_METRICS),
        close: jest.fn().mockResolvedValue(undefined),
      };
      queueInstances.set(name, instance);
      return instance;
    });
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  describe('configuration', () => {
    it('defaults to the documented thresholds when nothing is configured', () => {
      const service = createService();

      expect(service.getConfig()).toMatchObject({
        enabled: true,
        checkIntervalMs: MINUTE,
        queueDepthWarningThreshold: 70,
        queueDepthCriticalThreshold: 90,
        maxQueueDepth: 10_000,
        waitTimeWarningThresholdMs: 15 * MINUTE,
        waitTimeCriticalThresholdMs: 45 * MINUTE,
        failureRateWarningThreshold: 5,
        failureRateCriticalThreshold: 15,
        alertCooldownMs: 15 * MINUTE,
        alertEmails: [],
      });
    });

    it('reads every override from configuration, including parsed lists and floats', () => {
      const service = createService({
        QUEUE_ALERTING_ENABLED: 'false',
        QUEUE_ALERTING_CHECK_INTERVAL_MS: '5000',
        QUEUE_DEPTH_WARNING_THRESHOLD: '50',
        QUEUE_DEPTH_CRITICAL_THRESHOLD: '80',
        MAX_QUEUE_DEPTH: '200',
        QUEUE_WAIT_TIME_WARNING_MS: '1000',
        QUEUE_WAIT_TIME_CRITICAL_MS: '2000',
        QUEUE_FAILURE_RATE_WARNING: '2.5',
        QUEUE_FAILURE_RATE_CRITICAL: '7.5',
        QUEUE_PROCESSING_TIME_WARNING_MS: '3000',
        QUEUE_PROCESSING_TIME_CRITICAL_MS: '4000',
        QUEUE_FAILURE_RATE_WINDOW_MS: '5000',
        QUEUE_ALERT_COOLDOWN_MS: '6000',
        QUEUE_ALERT_EMAILS: 'oncall@example.test,platform@example.test',
        QUEUE_ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/queue',
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
      });

      expect(service.getConfig()).toMatchObject({
        enabled: false,
        checkIntervalMs: 5000,
        queueDepthWarningThreshold: 50,
        queueDepthCriticalThreshold: 80,
        maxQueueDepth: 200,
        failureRateWarningThreshold: 2.5,
        failureRateCriticalThreshold: 7.5,
        alertCooldownMs: 6000,
        alertEmails: ['oncall@example.test', 'platform@example.test'],
        slackWebhookUrl: 'https://hooks.slack.test/queue',
        alertWebhookUrl: 'https://hooks.example.test/queue',
      });
    });

    it('warns when unsupported email delivery is configured', async () => {
      const service = createService({
        QUEUE_ALERT_EMAILS: 'oncall@example.test',
      });
      const warn = jest
        .spyOn(service['logger'], 'warn')
        .mockImplementation(() => {});
      await service.onModuleInit();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('QUEUE_ALERT_EMAILS is not supported'),
      );
      await service.onModuleDestroy();
    });

    it('does not touch Redis or start a loop when alerting is disabled', async () => {
      const service = createService({ QUEUE_ALERTING_ENABLED: 'false' });

      await service.onModuleInit();

      expect(RedisMock).not.toHaveBeenCalled();
      expect(QueueMock).not.toHaveBeenCalled();
      expect(service['checkInterval']).toBeNull();
    });
  });

  describe('queue discovery', () => {
    beforeEach(() => {
      redisClient.scan
        .mockResolvedValueOnce([
          '42',
          [
            'bull:playwright-global:meta',
            'bull:unrelated-queue:meta',
            'bull:k6-eu-central:meta',
          ],
        ])
        .mockResolvedValueOnce([
          '0',
          ['bull:monitor-us-east:meta', 'not-a-bull-key'],
        ]);
    });

    it('keeps static queues and only dynamic queues with a monitored prefix, across SCAN pages', () => {
      const service = createService();
      service['redisClient'] = redisClient as unknown as Redis;

      const names = service['discoverQueueNames']();

      return expect(names).resolves.toEqual([
        'data-lifecycle-cleanup',
        'data-lifecycle-urgent',
        'deletion-purge',
        'job-scheduler',
        'k6-eu-central',
        'k6-global',
        'mobile-push',
        'monitor-scheduler',
        'monitor-us-east',
        'playwright-global',
        'sre-alert-triage',
        'sre-incident-renotify',
        'status-page-jobs',
      ]);
    });

    it('opens a Queue for each discovered name and closes the ones that disappeared', async () => {
      const service = createService();
      service['redisClient'] = redisClient as unknown as Redis;
      const staleClose = jest.fn().mockResolvedValue(undefined);
      service['queues'].set('removed-queue', {
        close: staleClose,
      } as unknown as Queue);
      service['state'].metricsHistory.set('removed-queue', []);

      await service['syncQueues']();

      expect(staleClose).toHaveBeenCalled();
      expect(service['queues'].has('removed-queue')).toBe(false);
      expect([...service['queues'].keys()]).toContain('playwright-global');
      expect(RedisMock).not.toHaveBeenCalled();
    });
  });

  describe('collectQueueMetrics', () => {
    it('maps BullMQ counts and derives failure rate from recent samples', async () => {
      const service = createService({
        QUEUE_FAILURE_RATE_WINDOW_MS: String(15 * MINUTE),
      });
      const oldest = Date.now() - 5 * MINUTE;
      const startedAt = Date.now() - 3 * MINUTE;
      const queue = {
        toKey: (type: string) => `bull:playwright-global:${type}`,
        getJobCounts: jest.fn().mockResolvedValue({
          waiting: 3,
          prioritized: 1,
          active: 2,
          completed: 10,
          failed: 1,
          delayed: 3,
          'waiting-children': 5,
        }),
        isPaused: jest.fn().mockResolvedValue(true),
        getJobs: jest.fn(
          (types: string[], _start: number, _end: number, asc?: boolean) => {
            if (types[0] !== 'active') {
              return Promise.resolve([{ timestamp: oldest }]);
            }
            const shared = { id: 'b', processedOn: startedAt + MINUTE };
            return Promise.resolve(
              asc
                ? [
                    { id: 'a', processedOn: startedAt, stalledCounter: 0 },
                    // Finished between the range read and the hash read.
                    undefined,
                    { ...shared, stalledCounter: 0 },
                  ]
                : [
                    // Just rerun after a stall: at the head of the list.
                    { id: 'c', processedOn: Date.now(), stalledCounter: 1 },
                    { ...shared, stalledCounter: 0 },
                  ],
            );
          },
        ),
        getMetrics: jest.fn().mockResolvedValue(NO_METRICS),
      } as unknown as Queue;

      const first = await service['collectQueueMetrics'](
        'playwright-global',
        queue,
      );
      service['updateMetricsHistory']('playwright-global', first);
      const second = await service['collectQueueMetrics'](
        'playwright-global',
        queue,
      );

      expect(first).toMatchObject({
        name: 'playwright-global',
        waiting: 4,
        active: 2,
        completed: 10,
        failed: 1,
        delayed: 3,
        paused: 1,
        waitingChildren: 5,
        oldestJobTimestamp: oldest,
        oldestActiveStartedAt: startedAt,
        stalledActiveJobs: 1,
        failureRate: 0,
      });
      // Oldest active jobs: ascending read from the tail of the active list.
      expect(queue.getJobs).toHaveBeenCalledWith(['active'], 0, 4, true);
      expect(queue.getJobs).toHaveBeenCalledWith(['active'], 0, 4);
      // Job counts alone (10 completed, 1 failed) never produce a rate.
      expect(second.failureRate).toBe(0);
    });

    it('alerts on an old waiting job queued behind newer ones', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService();
      // BullMQ lists: wait is newest-first (LPUSH), prioritized is a FIFO zset
      // per priority. A ranged read applies to each list separately.
      const lists: Record<string, Array<{ timestamp: number }>> = {
        wait: [5, 10, 50].map((ago) => ({ timestamp: NOW - ago * MINUTE })),
        prioritized: [20, 2].map((ago) => ({ timestamp: NOW - ago * MINUTE })),
      };
      const queue = {
        toKey: (type: string) => `bull:q:${type}`,
        getJobCounts: jest.fn().mockResolvedValue({ waiting: 5 }),
        isPaused: jest.fn().mockResolvedValue(false),
        getJobs: jest.fn(
          (types: string[], start: number, end: number, asc?: boolean) =>
            Promise.resolve(
              types.flatMap((type) => {
                const list = lists[type === 'waiting' ? 'wait' : type] ?? [];
                const ordered =
                  asc && type === 'waiting' ? [...list].reverse() : list;
                return ordered.slice(start, end + 1);
              }),
            ),
        ),
        getMetrics: jest.fn().mockResolvedValue(NO_METRICS),
      } as unknown as Queue;

      const result = await service['collectQueueMetrics']('q', queue);

      expect(result.oldestJobTimestamp).toBe(NOW - 50 * MINUTE);
      expect(service['evaluateThresholds'](result)).toEqual([
        expect.objectContaining({
          alertType: 'WAIT_TIME_HIGH',
          severity: 'critical',
        }),
      ]);
    });

    it('alerts when scheduled jobs are overdue because nothing runs them, and not before they are due', async () => {
      jest.useFakeTimers({ now: NOW - 30 * MINUTE });
      const service = createService();
      const queue = metricsQueue(null, null, { delayed: 1 });
      await service['collectQueueMetrics']('q', queue);
      // Checks go on every minute, so the queues stayed readable all along.
      service['lastQueueReadAt'] = NOW - MINUTE;
      jest.setSystemTime(NOW);
      const dueIn = (minutes: number) =>
        redisClient.zrange.mockResolvedValue([
          'job',
          String((NOW + minutes * MINUTE) * 0x1000 + 3),
        ]);

      dueIn(5);
      const early = await service['collectQueueMetrics']('q', queue);
      expect(early.oldestJobTimestamp).toBeNull();

      dueIn(-20);
      const late = await service['collectQueueMetrics']('q', queue);
      expect(late.oldestJobTimestamp).toBe(NOW - 20 * MINUTE);
      expect(service['evaluateThresholds'](late)).toEqual([
        expect.objectContaining({
          alertType: 'WAIT_TIME_HIGH',
          severity: 'warning',
          message: 'A scheduled job is overdue by 20.0 minutes',
        }),
      ]);
    });

    it('gives the consumers time to catch up after downtime before calling scheduled jobs overdue', async () => {
      jest.useFakeTimers({ now: NOW });
      redisClient.zrange.mockResolvedValue([
        'job',
        String((NOW - 60 * MINUTE) * 0x1000),
      ]);
      const service = createService();
      const queue = metricsQueue(null, null, { delayed: 1 });
      const lateMinutes = async () =>
        (Date.now() -
          (await service['collectQueueMetrics']('q', queue))
            .oldestJobTimestamp!) /
        MINUTE;

      // The first read of a worker that just started.
      expect(await lateMinutes()).toBe(0);
      for (let minute = 1; minute <= 16; minute++) {
        jest.setSystemTime(NOW + minute * MINUTE);
        expect(await lateMinutes()).toBe(minute);
      }
      // The first read after a Redis outage of 20 minutes.
      jest.setSystemTime(NOW + 36 * MINUTE);
      expect(await lateMinutes()).toBe(0);
    });

    function serviceWithSamples() {
      jest.useFakeTimers({ now: NOW });
      const service = createService({
        QUEUE_FAILURE_RATE_WINDOW_MS: String(15 * MINUTE),
      });
      service['state'].metricsHistory.set(
        'q',
        [2, 1].map((ago) =>
          metrics({ name: 'q', timestamp: new Date(NOW - ago * MINUTE) }),
        ),
      );
      return service;
    }

    it('reports ~0.1% for a removeOnComplete queue with 1000 completed and 1 failed', async () => {
      const service = serviceWithSamples();
      // Job counts show nothing completed and a retained failure backlog.
      const queue = metricsQueue(
        bullMetrics([200, 200, 200, 200, 200]),
        bullMetrics([0, 0, 1, 0, 0]),
        { completed: 0, failed: 100 },
      );

      const result = await service['collectQueueMetrics']('q', queue);

      expect(result.failureRate).toBeCloseTo((1 / 1001) * 100, 5);
      expect(service['evaluateThresholds'](result)).toEqual([]);
    });

    it('reports the true rate for a queue whose failed count sits at the removeOnFail cap', async () => {
      const service = serviceWithSamples();
      const queue = metricsQueue(bullMetrics([5, 5]), bullMetrics([5, 5]), {
        completed: 0,
        failed: 100,
      });

      const result = await service['collectQueueMetrics']('q', queue);

      expect(result.failureRate).toBe(50);
      expect(service['evaluateThresholds'](result)).toEqual([
        expect.objectContaining({
          alertType: 'FAILURE_RATE_HIGH',
          severity: 'critical',
        }),
      ]);
    });

    it('reports 0% and no alert when the queue has no metrics data', async () => {
      const service = serviceWithSamples();
      const queue = metricsQueue(null, null, { completed: 0, failed: 100 });

      const result = await service['collectQueueMetrics']('q', queue);

      expect(result.failureRate).toBe(0);
      expect(service['evaluateThresholds'](result)).toEqual([]);
    });

    it('sums only the minutes inside the window', async () => {
      const service = serviceWithSamples();
      // 14 earlier points plus the pending minute fill the 15-minute window;
      // the failures in the 15th point and beyond are older than the window.
      const queue = metricsQueue(
        bullMetrics([...Array<number>(14).fill(10), 0, 0], { pending: 5 }),
        bullMetrics([...Array<number>(14).fill(0), 50, 50]),
      );

      const result = await service['collectQueueMetrics']('q', queue);

      expect(queue.getMetrics).toHaveBeenCalledWith('failed', 0, 14);
      expect(result.failureRate).toBe(0);
    });
  });

  describe('stalledCounter tracking', () => {
    function activeQueue(jobs: () => unknown[]) {
      return {
        toKey: (type: string) => `bull:q:${type}`,
        getJobCounts: jest.fn().mockResolvedValue({ active: 1 }),
        isPaused: jest.fn().mockResolvedValue(false),
        getJobs: jest.fn((types: string[]) =>
          Promise.resolve(types[0] === 'active' ? jobs() : []),
        ),
        getMetrics: jest.fn().mockResolvedValue(NO_METRICS),
      } as unknown as Queue;
    }
    const job = (id: string, stalledCounter: number, ageMs: number) => ({
      id,
      stalledCounter,
      processedOn: Date.now() - ageMs,
    });

    it('ignores a job that stalled once and recovered, but alerts on each new increase', async () => {
      const service = createService();
      let jobs = [job('a', 0, 30 * MINUTE)];
      const queue = activeQueue(() => jobs);
      const stalled = async () =>
        (await service['collectQueueMetrics']('q', queue)).stalledActiveJobs;

      expect(await stalled()).toBe(0);
      jobs = [job('a', 1, 10 * 1000)];
      expect(await stalled()).toBe(1);
      jobs = [job('a', 1, 2 * MINUTE)];
      expect(await stalled()).toBe(0);
      jobs = [job('a', 2, 10 * 1000)];
      expect(await stalled()).toBe(1);
    });

    it('records an old unseen stalled job silently (restart case)', async () => {
      const service = createService();
      const queue = activeQueue(() => [job('a', 1, 30 * MINUTE)]);
      const result = await service['collectQueueMetrics']('q', queue);
      expect(result.stalledActiveJobs).toBe(0);
    });

    it('alerts when a job rerun while watched is first sampled later', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService();
      let jobs = [job('b', 0, MINUTE)];
      const queue = activeQueue(() => jobs);
      await service['collectQueueMetrics']('q', queue);
      // 'a' stalled and reran 3 minutes in, outside the sample; it is first
      // seen 10 minutes in, long after the last check interval.
      jest.setSystemTime(NOW + 10 * MINUTE);
      jobs = [job('a', 1, 7 * MINUTE), job('b', 0, 11 * MINUTE)];
      expect(
        (await service['collectQueueMetrics']('q', queue)).stalledActiveJobs,
      ).toBe(1);
      // Seen now: no repeat alert while its counter stays at 1.
      expect(
        (await service['collectQueueMetrics']('q', queue)).stalledActiveJobs,
      ).toBe(0);
    });

    it('still alerts for a recovered job running past the queue limit', async () => {
      const service = createService();
      const queue = activeQueue(() => [job('a', 1, 71 * MINUTE)]);
      await service['collectQueueMetrics']('k6-global', queue);
      const metrics = await service['collectQueueMetrics']('k6-global', queue);
      expect(metrics.stalledActiveJobs).toBe(0);
      expect(
        service['evaluateThresholds'](metrics).map((a) => a.alertType),
      ).toContain('QUEUE_STALLED');
    });

    it('keeps a baseline while a job is out of the sample, then prunes it', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService();
      let jobs = [job('a', 0, 30 * MINUTE), job('b', 0, MINUTE)];
      const queue = activeQueue(() => jobs);
      await service['collectQueueMetrics']('q', queue);
      // 'a' leaves the sample but is still active and reran after one stall.
      jobs = [job('b', 0, 2 * MINUTE)];
      await service['collectQueueMetrics']('q', queue);
      expect(service['seenStalledCounters'].get('q')!.get('a')?.counter).toBe(
        0,
      );
      jobs = [job('a', 1, 2 * MINUTE), job('b', 0, 3 * MINUTE)];
      expect(
        (await service['collectQueueMetrics']('q', queue)).stalledActiveJobs,
      ).toBe(1);
      // Unseen for longer than the stall limit: dropped.
      jobs = [job('b', 0, 4 * MINUTE)];
      jest.setSystemTime(NOW + 2 * 60 * MINUTE);
      await service['collectQueueMetrics']('q', queue);
      expect([...service['seenStalledCounters'].get('q')!.keys()]).toEqual([
        'b',
      ]);
    });

    it('does not record baselines when a later read fails', async () => {
      const service = createService();
      const failing = {
        ...activeQueue(() => [job('a', 1, 10 * 1000)]),
        getMetrics: jest.fn().mockRejectedValue(new Error('redis down')),
      } as unknown as Queue;
      await expect(
        service['collectQueueMetrics']('q', failing),
      ).rejects.toThrow('redis down');
      expect(service['seenStalledCounters'].has('q')).toBe(false);
    });
  });

  describe('failure-rate minimum volume', () => {
    // No local samples: the first check after a restart already has a rate.
    function lowTrafficService() {
      jest.useFakeTimers({ now: NOW });
      return createService();
    }

    it('does not alert on a single failed job', async () => {
      const service = lowTrafficService();

      const result = await service['collectQueueMetrics'](
        'q',
        metricsQueue(null, collectMetrics(finishedAt(3, 1))),
      );

      expect(result.failureRate).toBe(0);
      expect(service['evaluateThresholds'](result)).toEqual([]);
    });

    it('alerts once enough jobs finished: 3 failed of 6', async () => {
      const service = lowTrafficService();

      const result = await service['collectQueueMetrics'](
        'q',
        metricsQueue(
          collectMetrics(finishedAt(4, 3)),
          collectMetrics(finishedAt(3, 3)),
        ),
      );

      expect(result.failureRate).toBe(50);
      expect(service['evaluateThresholds'](result)).toEqual([
        expect.objectContaining({ alertType: 'FAILURE_RATE_HIGH' }),
      ]);
    });
  });

  describe('finishedInWindow', () => {
    /** Jobs whose finish minute is one of the last `window` minutes. */
    function trueCount(times: number[], window: number) {
      const nowMinute = Math.floor(NOW / MINUTE);
      return times.filter((t) => {
        const minute = Math.floor(t / MINUTE);
        return minute > nowMinute - window && minute <= nowMinute;
      }).length;
    }

    it.each([
      ['jobs in the current minute', [finishedAt(0, 7)], 15],
      ['a burst 20 minutes ago, outside the window', [finishedAt(20, 9)], 15],
      [
        'a burst 20 minutes ago, inside a wider window',
        [finishedAt(20, 9)],
        30,
      ],
      [
        'a gap longer than the window',
        [finishedAt(40, 6), finishedAt(3, 2), finishedAt(1, 4)],
        15,
      ],
      [
        'a gap longer than the stored 60 points',
        [finishedAt(90, 8), finishedAt(5, 3), finishedAt(0, 1)],
        15,
      ],
      [
        'a steady trickle across the window edge',
        Array.from({ length: 25 }, (_, i) => finishedAt(24 - i, 2)),
        15,
      ],
    ])('matches BullMQ for %s', (_label, batches, window) => {
      const times = batches.flat();

      expect(finishedInWindow(collectMetrics(times)(), window, NOW)).toBe(
        trueCount(times, window),
      );
    });

    it('matches BullMQ when the writer clock lags behind the reader', () => {
      // Writer is 2 minutes behind: its last 15 minutes are the reader's
      // minutes 2..16 ago, so the reader sees 13 of them.
      const lagged = NOW - 2 * MINUTE;
      const times = Array.from({ length: 20 }, (_, i) =>
        finishedAt(19 - i, 1, lagged),
      ).flat();

      expect(finishedInWindow(collectMetrics(times)(), 15, NOW)).toBe(
        trueCount(times, 15),
      );
    });

    it('clamps a prevTS in the future instead of reading extra points', () => {
      // Writer is 2 minutes ahead: its newest minute is treated as now.
      const ahead = NOW + 2 * MINUTE;
      const times = [...finishedAt(10, 4, ahead), ...finishedAt(0, 3, ahead)];

      expect(finishedInWindow(collectMetrics(times)(), 15, NOW)).toBe(7);
    });

    it('clamps a window wider than the stored points to 60 minutes', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService({
        QUEUE_FAILURE_RATE_WINDOW_MS: String(120 * MINUTE),
      });
      service['state'].metricsHistory.set('q', [
        metrics({ name: 'q', timestamp: new Date(NOW - 2 * MINUTE) }),
        metrics({ name: 'q', timestamp: new Date(NOW - MINUTE) }),
      ]);
      const queue = metricsQueue(
        collectMetrics([...finishedAt(90, 10), ...finishedAt(30, 10)]),
        collectMetrics([...finishedAt(90, 10), ...finishedAt(30, 10)]),
      );

      const result = await service['collectQueueMetrics']('q', queue);

      expect(queue.getMetrics).toHaveBeenCalledWith('failed', 0, 59);
      expect(result.failureRate).toBe(50);
    });

    it('counts jobs pending in the newest minute', () => {
      expect(finishedInWindow(bullMetrics([], { pending: 1 })(), 15, NOW)).toBe(
        1,
      );
    });

    it('drops minutes that fell out of the window while the queue was quiet', () => {
      // Last push 10 minutes ago: pending + 4 points are still inside 15 minutes.
      const quiet = bullMetrics([1, 1, 1, 1, 1, 1], {
        staleMinutes: 10,
        pending: 1,
      })();

      expect(finishedInWindow(quiet, 15, NOW)).toBe(5);
      expect(finishedInWindow(quiet, 10, NOW)).toBe(0);
    });

    it('returns 0 when there is no data yet', () => {
      expect(finishedInWindow(NO_METRICS, 15, NOW)).toBe(0);
    });
  });

  describe('evaluateThresholds', () => {
    const config = { MAX_QUEUE_DEPTH: '100' };

    it('emits nothing for a healthy queue', () => {
      const service = createService(config);

      expect(
        service['evaluateThresholds'](metrics({ waiting: 1, active: 1 })),
      ).toEqual([]);
    });

    it.each([
      [75, 'warning'],
      [95, 'critical'],
    ])('classifies %i%% queue depth as %s', (depth, severity) => {
      const service = createService(config);

      const alerts = service['evaluateThresholds'](
        metrics({ waiting: depth }),
      ) as Array<{
        alertType: string;
        severity: string;
      }>;

      expect(alerts).toEqual([
        expect.objectContaining({ alertType: 'QUEUE_DEPTH_HIGH', severity }),
      ]);
    });

    it.each([
      [16, 'warning'],
      [46, 'critical'],
    ])('classifies a %i minute wait as %s', (minutes, severity) => {
      const service = createService(config);

      const alerts = service['evaluateThresholds'](
        metrics({ oldestJobTimestamp: Date.now() - minutes * MINUTE }),
      ) as Array<{ alertType: string; severity: string }>;

      expect(alerts).toEqual([
        expect.objectContaining({ alertType: 'WAIT_TIME_HIGH', severity }),
      ]);
    });

    it.each([
      [6, 'warning'],
      [20, 'critical'],
    ])('classifies a %i%% failure rate as %s', (rate, severity) => {
      const service = createService(config);

      const alerts = service['evaluateThresholds'](
        metrics({ failureRate: rate }),
      ) as Array<{
        alertType: string;
        severity: string;
      }>;

      expect(alerts).toEqual([
        expect.objectContaining({ alertType: 'FAILURE_RATE_HIGH', severity }),
      ]);
    });

    it.each([
      [16, 'warning'],
      [31, 'critical'],
    ])(
      'classifies a %i minute average processing time as %s',
      (minutes, severity) => {
        const service = createService(config);

        const alerts = service['evaluateThresholds'](
          metrics({ averageProcessingTime: minutes * MINUTE }),
        ) as Array<{ alertType: string; severity: string }>;

        expect(alerts).toEqual([
          expect.objectContaining({
            alertType: 'PROCESSING_TIME_HIGH',
            severity,
          }),
        ]);
      },
    );

    describe('stalled queue', () => {
      function stallAlerts(overrides: Partial<QueueMetrics>) {
        jest.useFakeTimers({ now: NOW });
        // No history: the check needs no warm-up after a restart.
        return createService(config)['evaluateThresholds'](
          metrics({ active: 1, ...overrides }),
        );
      }

      it('does not alert on a healthy 20-minute k6 run', () => {
        expect(
          stallAlerts({
            name: 'k6-global',
            oldestActiveStartedAt: NOW - 20 * MINUTE,
          }),
        ).toEqual([]);
      });

      it('alerts once a job runs past the queue timeout', () => {
        expect(
          stallAlerts({
            name: 'k6-global',
            oldestActiveStartedAt: NOW - 71 * MINUTE,
          }),
        ).toEqual([
          expect.objectContaining({
            alertType: 'QUEUE_STALLED',
            severity: 'critical',
            message: expect.stringContaining('running for 71.0 minutes'),
            threshold: 70 * MINUTE,
          }),
        ]);
      });

      it('alerts when BullMQ reported an active job as stalled', () => {
        expect(
          stallAlerts({
            oldestActiveStartedAt: NOW - MINUTE,
            stalledActiveJobs: 1,
          }),
        ).toEqual([
          expect.objectContaining({
            alertType: 'QUEUE_STALLED',
            message: expect.stringContaining('1 active job(s) rerun'),
          }),
        ]);
      });

      it('raises one alert when a job is both stalled and over the limit', () => {
        expect(
          stallAlerts({
            oldestActiveStartedAt: NOW - 90 * MINUTE,
            stalledActiveJobs: 2,
          }),
        ).toEqual([
          expect.objectContaining({
            alertType: 'QUEUE_STALLED',
            currentValue: 2,
          }),
        ]);
      });

      it('does not alert at exactly the limit', () => {
        expect(
          stallAlerts({ oldestActiveStartedAt: NOW - 70 * MINUTE }),
        ).toEqual([]);
      });

      it('does not alert when no active job could be read', () => {
        expect(stallAlerts({ active: 3, oldestActiveStartedAt: null })).toEqual(
          [],
        );
      });

      it('does not alert on a busy queue whose jobs are young', () => {
        expect(
          stallAlerts({ active: 5, oldestActiveStartedAt: NOW - 2 * MINUTE }),
        ).toEqual([]);
      });

      it('bounds monitor checks by their lock, but not the monitor scheduler', () => {
        expect(
          stallAlerts({
            name: 'monitor-us-east',
            oldestActiveStartedAt: NOW - 21 * MINUTE,
          }),
        ).toEqual([expect.objectContaining({ alertType: 'QUEUE_STALLED' })]);
        expect(
          stallAlerts({
            name: 'monitor-scheduler',
            oldestActiveStartedAt: NOW - 21 * MINUTE,
          }),
        ).toEqual([]);
      });

      it.each([
        ['playwright-global', 70],
        ['k6-eu-central', 70],
        ['monitor-eu-central', 20],
        ['monitor-scheduler', 70],
        ['data-lifecycle-cleanup', 70],
        ['unmapped-queue', 70],
      ])('uses a %s limit of %i minutes', (name, minutes) => {
        expect(stallLimitMs(name)).toBe(minutes * MINUTE);
      });
    });
  });

  describe('processAlerts', () => {
    function alertFor(
      service: QueueAlertingService,
      severity: 'warning' | 'critical' = 'warning',
    ) {
      return {
        id: `alert-${severity}`,
        queueName: 'playwright-global',
        alertType: 'QUEUE_DEPTH_HIGH' as const,
        severity,
        message: 'Queue depth high',
        currentValue: 80,
        threshold: 70,
        timestamp: new Date(),
        resolved: false,
      };
    }

    it('notifies Slack and the generic webhook once for a new alert', async () => {
      const service = createService({
        QUEUE_ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/queue',
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
      });

      await service['processAlerts']([alertFor(service)]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [slackUrl, slackInit] = fetchMock.mock.calls[0] as [
        string,
        { body: string },
      ];
      const [webhookUrl, webhookInit] = fetchMock.mock.calls[1] as [
        string,
        { body: string },
      ];
      expect(slackUrl).toBe('https://hooks.slack.test/queue');
      expect(JSON.parse(slackInit.body)).toMatchObject({
        attachments: [
          expect.objectContaining({
            color: '#ffc107',
            title: 'Queue Alert: playwright-global',
            fields: expect.arrayContaining([
              { title: 'Type', value: 'QUEUE_DEPTH_HIGH', short: true },
              { title: 'Severity', value: 'WARNING', short: true },
            ]),
          }),
        ],
      });
      expect(webhookUrl).toBe('https://hooks.example.test/queue');
      expect(JSON.parse(webhookInit.body)).toMatchObject({
        type: 'queue_alert',
        alert: expect.objectContaining({ alertType: 'QUEUE_DEPTH_HIGH' }),
      });
      expect(service.getActiveAlerts()).toHaveLength(1);
    });

    it('does not re-notify while the same severity stays active', async () => {
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
      });

      await service['processAlerts']([alertFor(service)]);
      await service['processAlerts']([alertFor(service)]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(service.getActiveAlerts()).toHaveLength(1);
    });

    it('re-notifies when an active alert escalates', async () => {
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
      });

      await service['processAlerts']([alertFor(service, 'warning')]);
      await service['processAlerts']([alertFor(service, 'critical')]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(service.getActiveAlerts()[0].severity).toBe('critical');
    });

    it('marks an alert resolved when the condition clears', async () => {
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
      });
      await service['processAlerts']([alertFor(service)]);

      await service['processAlerts']([]);

      expect(service.getActiveAlerts()).toHaveLength(0);
      expect(service.getAlertHistory()).toEqual([
        expect.objectContaining({
          resolved: true,
          resolvedAt: expect.any(Date),
        }),
      ]);
    });

    it('suppresses a re-alert that fires inside the cooldown window', async () => {
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
        QUEUE_ALERT_COOLDOWN_MS: String(15 * MINUTE),
      });
      await service['processAlerts']([alertFor(service)]);
      await service['processAlerts']([]);

      await service['processAlerts']([alertFor(service)]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(service.getActiveAlerts()).toHaveLength(0);
    });

    it('alerts again once the cooldown has elapsed', async () => {
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
        QUEUE_ALERT_COOLDOWN_MS: '0',
      });
      await service['processAlerts']([alertFor(service)]);
      await service['processAlerts']([]);

      await service['processAlerts']([alertFor(service)]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(service.getActiveAlerts()).toHaveLength(1);
    });

    it('keeps the alert loop alive when a notification channel fails', async () => {
      fetchMock.mockRejectedValue(new Error('slack is down'));
      const service = createService({
        QUEUE_ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/queue',
      });

      await expect(
        service['processAlerts']([alertFor(service)]),
      ).resolves.toBeUndefined();
      expect(service.getActiveAlerts()).toHaveLength(1);
    });

    it('trims alert history to the most recent 1000 entries', async () => {
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://hooks.example.test/queue',
      });
      service['state'].alertHistory = Array.from({ length: 1005 }, () => ({
        ...alertFor(service),
        resolved: true,
        resolvedAt: new Date(),
      }));

      await service['processAlerts']([]);

      expect(service.getAlertHistory(2000)).toHaveLength(1000);
    });
  });

  describe('lifecycle', () => {
    it('starts monitoring on init and clears it on destroy', async () => {
      jest.useFakeTimers();
      const service = createService();

      await service.onModuleInit();
      expect(RedisMock).toHaveBeenCalledTimes(1);
      expect(redisClient.ping).toHaveBeenCalled();
      expect(service['checkInterval']).not.toBeNull();

      await service.onModuleDestroy();
      expect(service['checkInterval']).toBeNull();
      expect(redisClient.quit).toHaveBeenCalled();
    });

    it('closes every monitored queue during cleanup', async () => {
      const service = createService();
      await service.onModuleInit();
      const closeCalls = [...queueInstances.values()].map(
        (queue) => queue.close,
      );

      await service.onModuleDestroy();

      for (const close of closeCalls) expect(close).toHaveBeenCalled();
      expect(service['queues'].size).toBe(0);
    });

    it('disconnects the duplicated connection of every queue, including ones that disappear, without waiting for a reply', async () => {
      const service = createService();
      await service.onModuleInit();
      expect(duplicates.length).toBeGreaterThan(0);
      const [first] = duplicates;
      // A socket that stops replying: a quit() would never settle and stall the health check.
      for (const connection of duplicates)
        connection.quit.mockReturnValue(new Promise(() => undefined));
      expect(first.on).toHaveBeenCalledWith('error', expect.any(Function));
      const [firstName] = [...service['queues'].keys()];
      service['discoverQueueNames'] = jest.fn().mockResolvedValue([]);
      await service['syncQueues']();
      expect(first.disconnect).toHaveBeenCalledTimes(1);
      expect(service['queues'].has(firstName)).toBe(false);

      await service.onModuleDestroy();
      for (const connection of duplicates)
        expect(connection.disconnect).toHaveBeenCalledTimes(1);
    });

    it('alerts once when queues cannot be read for 5 minutes, and resolves when they can again', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService({ QUEUE_ALERT_WEBHOOK_URL: 'https://ops' });
      const queue = metricsQueue(null, null, {});
      service['queues'].set('playwright-global', queue);
      await service['runHealthCheck']();
      // Redis goes away: ioredis keeps the command waiting for a reconnect.
      let reconnect: (reply: unknown) => void = () => undefined;
      redisClient.scan.mockReturnValue(
        new Promise((resolve) => (reconnect = resolve)),
      );
      const hanging = service['runHealthCheck']();

      jest.setSystemTime(NOW + 4 * MINUTE);
      await service['runHealthCheck']();
      expect(fetchMock).not.toHaveBeenCalled();

      jest.setSystemTime(NOW + 6 * MINUTE);
      await service['runHealthCheck']();
      await service['runHealthCheck']();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(service.getActiveAlerts()).toEqual([
        expect.objectContaining({
          queueName: 'all queues',
          alertType: 'QUEUE_CHECK_FAILED',
          severity: 'critical',
          message: expect.stringContaining(
            'No queue could be read for 6.0 minutes',
          ),
        }),
      ]);

      reconnect(['0', []]);
      await hanging;
      expect(service.getActiveAlerts()).toEqual([]);
      expect(service.getAlertHistory()).toHaveLength(1);
    });

    it('applies the cooldown to a second outage soon after the first', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService({
        QUEUE_ALERT_WEBHOOK_URL: 'https://ops',
        QUEUE_ALERT_COOLDOWN_MS: String(15 * MINUTE),
      });
      const readAt = (minute: number) => {
        service['lastQueueReadAt'] = NOW + minute * MINUTE;
      };
      const watchAt = async (minute: number) => {
        jest.setSystemTime(NOW + minute * MINUTE);
        await service['alertIfQueuesUnreadable']();
      };
      readAt(0);
      await watchAt(5);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      readAt(6);
      jest.setSystemTime(NOW + 6 * MINUTE);
      await service['processAlerts']([]);
      await watchAt(11);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Still down once the cooldown is over.
      await watchAt(20);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('alerts when the worker starts while Redis is unreachable', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService({ QUEUE_ALERT_WEBHOOK_URL: 'https://ops' });
      let connect: (reply: unknown) => void = () => undefined;
      redisClient.ping.mockReturnValue(
        new Promise((resolve) => (connect = resolve)),
      );
      const starting = service.onModuleInit();
      await jest.advanceTimersByTimeAsync(7 * MINUTE);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      connect('PONG');
      await starting;
      await service.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('keeps the alert open while a check completes without reading any queue', async () => {
      jest.useFakeTimers({ now: NOW });
      const service = createService({ QUEUE_ALERT_WEBHOOK_URL: 'https://ops' });
      redisClient.zrange.mockRejectedValue(new Error('NOPERM'));
      for (let minute = 0; minute <= 10; minute++) {
        jest.setSystemTime(NOW + minute * MINUTE);
        await service['runHealthCheck']();
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(service.getActiveAlerts()).toHaveLength(1);
    });

    it('skips a tick that is already running instead of overlapping health checks', async () => {
      const service = createService();
      service['healthCheckInProgress'] = true;
      service['redisClient'] = redisClient as unknown as Redis;
      const syncSpy = jest.spyOn(service as unknown as Internals, 'syncQueues');

      await service['runHealthCheck']();

      expect(syncSpy).not.toHaveBeenCalled();
      expect(service['healthCheckInProgress']).toBe(true);
    });
  });

  describe('getters', () => {
    it('exposes metrics, active alerts and a defensive config copy', () => {
      const service = createService();
      service['updateMetricsHistory']('q', metrics({ name: 'q' }));

      expect(service.getMetrics().get('q')).toHaveLength(1);
      expect(service.getActiveAlerts()).toEqual([]);

      const config = service.getConfig();
      config.enabled = false;
      expect(service.getConfig().enabled).toBe(true);
    });
  });
});
