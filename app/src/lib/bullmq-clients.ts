import type { Queue, QueueEvents, Worker } from "bullmq";
import type { Redis } from "ioredis";

/**
 * The Redis clients behind a BullMQ object. BullMQ 5 exposes them as `client` and the private
 * `blockingConnection.client`; BullMQ 6 moves both to `backend`. Every place that needs the raw client goes through
 * here, so the major upgrade changes no caller. Drop the version 5 half once version 6 is the only one installed.
 * Mirrors worker/src/common/bullmq-clients.ts (the app and worker share no package).
 */
interface RedisClients {
  client: Promise<Redis>;
  blockingConnection?: { client: Promise<Redis> };
  backend?: { client: Promise<Redis>; blockingClient?: Promise<Redis> };
}

/** The connection used for ordinary commands. For a QueueEvents it is the blocking one, which it owns. */
export function commandClient(source: Queue | QueueEvents | Worker): Promise<Redis> {
  const clients = source as unknown as RedisClients;
  return clients.backend ? clients.backend.client : clients.client;
}

/** The connection a Worker blocks on while waiting for jobs; undefined for a Worker that has none. */
export function blockingClient(worker: Worker): Promise<Redis> | undefined {
  const clients = worker as unknown as RedisClients;
  return clients.backend ? clients.backend.blockingClient : clients.blockingConnection?.client;
}
