import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { blockingClient, commandClient } from '../src/common/bullmq-clients';
import {
  ConsumerWatchdogService,
  registerConsumer,
} from '../src/common/consumer-watchdog.service';

// The watchdog reads clients BullMQ keeps private, so fakes cannot show that they moved: a healthy worker would be
// restarted every five minutes. Runs against the installed BullMQ.
const MIN = 60_000;
let redis: Redis;
let queue: Queue;
let worker: Worker;
let service: ConsumerWatchdogService;
let unregister: () => void;

beforeEach(async () => {
  if (!process.env.TEST_REDIS_URL) throw new Error('TEST_REDIS_URL required');
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const name = `test-watchdog-${randomUUID()}`;
  redis = new Redis(process.env.TEST_REDIS_URL, { maxRetriesPerRequest: null });
  queue = new Queue(name, { connection: redis });
  worker = new Worker(name, () => Promise.resolve(), { connection: redis });
  await worker.waitUntilReady();
  service = new ConsumerWatchdogService();
  unregister = registerConsumer(() => [worker]);
});
afterEach(async () => {
  unregister?.();
  await worker?.close(true);
  await queue?.obliterate({ force: true });
  await queue?.close();
  await redis?.quit();
  jest.restoreAllMocks();
});

it('keeps a working consumer healthy', async () => {
  await service.probe(0);
  await service.probe(5 * MIN);
  expect(service.isHealthy(10 * MIN)).toBe(true);
});

it('watches the real blocking connection: an ended one is counted and reconnected', async () => {
  const blocking = await blockingClient(worker)!;
  expect(blocking).not.toBe(await commandClient(worker));
  expect(blocking.status).toBe('ready');
  // Marked ended, not disconnected: BullMQ 5.81 reopens a plainly closed connection before a probe sees it.
  const original = blocking.connect.bind(blocking);
  const connect = jest.fn().mockResolvedValue(undefined);
  blocking.connect = connect; // BullMQ wraps the client in a proxy, which jest.spyOn cannot patch
  blocking.status = 'end';
  await service.probe(0);
  expect(connect).toHaveBeenCalled(); // BullMQ may try as well
  expect(service.isHealthy(5 * MIN)).toBe(false);
  blocking.status = 'ready';
  blocking.connect = original;
  await service.probe(MIN);
  expect(service.isHealthy(10 * MIN)).toBe(true);
});
