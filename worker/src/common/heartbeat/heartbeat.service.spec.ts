import {
  HeartbeatService,
  workerCapabilities,
  HEARTBEAT_INDEX_KEY,
  K6_QUEUE_INDEX_KEY,
} from './heartbeat.service';
import { ConfigService } from '@nestjs/config';

function fakeRedis() {
  const pipeline = {
    zadd: jest.fn().mockReturnThis(),
    zremrangebyscore: jest.fn().mockReturnThis(),
    expire: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
  };
  return {
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    zrem: jest.fn().mockResolvedValue(1),
    pipeline: jest.fn(() => pipeline),
    status: 'ready',
    pipelineCalls: pipeline,
  };
}
it('immediately publishes queue registration and removal instead of waiting for the next heartbeat', () => {
  const service = new HeartbeatService({
    get: (_key: string, fallback: unknown) => fallback,
  } as ConfigService);
  const redis = fakeRedis();
  service['redis'] = redis as never;
  service.addQueues(['monitor-eu']);
  expect(JSON.parse(redis.set.mock.calls[0][1]).queues).toContain('monitor-eu');
  service.removeQueues(['monitor-eu']);
  expect(JSON.parse(redis.set.mock.calls[1][1]).queues).not.toContain(
    'monitor-eu',
  );
});

describe('workerCapabilities with the execution image', () => {
  beforeEach(() => {
    process.env.SUPERCHECK_VERSION = '1.4.0';
  });
  afterEach(() => {
    delete process.env.SUPERCHECK_VERSION;
  });

  it.each([
    ['a matching tag', 'ghcr.io/o/worker:1.4.0', true],
    ['a matching v tag', 'ghcr.io/o/worker:v1.4.0', true],
    ['an older tag', 'ghcr.io/o/worker:1.3.9', false],
    ['a registry port and no tag', 'localhost:5000/worker', true],
    ['a digest', 'ghcr.io/o/worker:1.3.9@sha256:abc', true],
    ['latest', 'ghcr.io/o/worker:latest', true],
    ['a floating minor tag', 'ghcr.io/o/worker:1.6', true],
    ['a named tag', 'ghcr.io/o/worker:prod', true],
    ['an older v tag', 'ghcr.io/o/worker:v1.3.9', false],
    ['no image', undefined, true],
  ])('with %s', (_n, image, reported) => {
    expect(workerCapabilities({ WORKER_IMAGE: image })).toEqual(
      reported ? ['agent-test'] : [],
    );
  });
});

it.each([
  ['ghcr.io/o/worker:1.0.0', '1.0.0'],
  ['user:secret@reg.io/o/worker:1.0.0@sha256:abc123', '@sha256:abc123'],
  ['user:secret@reg.io/o/worker', null],
  ['localhost:5000/worker', null],
])(
  'heartbeat image of %s carries only the tag or digest',
  (image, expected) => {
    process.env.WORKER_IMAGE = image;
    const service = new HeartbeatService({
      get: (_key: string, fallback: unknown) => fallback,
    } as ConfigService);
    const redis = fakeRedis();
    service['redis'] = redis as never;
    service.addQueues(['q']);
    delete process.env.WORKER_IMAGE;
    expect(JSON.parse(redis.set.mock.calls[0][1]).image).toBe(expected);
  },
);

it('publishes the worker version and image in the heartbeat', () => {
  process.env.WORKER_IMAGE = 'ghcr.io/o/worker:1.0.0';
  const service = new HeartbeatService({
    get: (_key: string, fallback: unknown) => fallback,
  } as ConfigService);
  const redis = fakeRedis();
  service['redis'] = redis as never;
  service.addQueues(['q']);
  delete process.env.WORKER_IMAGE;
  const payload = JSON.parse(redis.set.mock.calls[0][1]);
  expect(payload.image).toBe('1.0.0');
  expect(typeof payload.version).toBe('string');
});

describe('heartbeat indexes', () => {
  const setup = () => {
    const service = new HeartbeatService({
      get: (_key: string, fallback: unknown) => fallback,
    } as ConfigService);
    const redis = fakeRedis();
    service['redis'] = redis as never;
    return { service, redis };
  };

  it('indexes the worker with its expiry and trims expired members after each heartbeat', async () => {
    const { service, redis } = setup();
    jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await service['sendHeartbeat']();
    const [indexKey, expiry, id] = redis.pipelineCalls.zadd.mock.calls[0];
    expect(indexKey).toBe(HEARTBEAT_INDEX_KEY);
    expect(expiry).toBe(1_060_000);
    expect(redis.set.mock.calls[0][0]).toBe(
      `supercheck:worker-heartbeat:${id}`,
    );
    expect(redis.pipelineCalls.zremrangebyscore).toHaveBeenCalledWith(
      HEARTBEAT_INDEX_KEY,
      '-inf',
      '(1000000',
    );
    jest.restoreAllMocks();
  });

  it('records only k6 queues in the k6 queue index', async () => {
    const { service, redis } = setup();
    service['queues'] = new Set(['playwright-global', 'k6-eu', 'monitor-eu']);
    await service['sendHeartbeat']();
    const k6Adds = redis.pipelineCalls.zadd.mock.calls.filter(
      ([key]: [string]) => key === K6_QUEUE_INDEX_KEY,
    );
    expect(
      k6Adds.map(([, , queue]: [string, number, string]) => queue),
    ).toEqual(['k6-eu']);
  });

  it('keeps the heartbeat key when the index write fails', async () => {
    const { service, redis } = setup();
    redis.pipelineCalls.exec.mockRejectedValue(new Error('boom'));
    await expect(service['sendHeartbeat']()).resolves.toBeUndefined();
    expect(redis.set).toHaveBeenCalled();
  });

  it('removes the worker from the index on shutdown', async () => {
    const { service, redis } = setup();
    await service.onModuleDestroy();
    expect(redis.del).toHaveBeenCalledTimes(1);
    expect(redis.zrem).toHaveBeenCalledWith(
      HEARTBEAT_INDEX_KEY,
      expect.stringMatching(/-\d+$/),
    );
  });
});
