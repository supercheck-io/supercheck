import type { Queue } from "bullmq";
import type Redis from "ioredis";

// Everything a queue without jobs leaves in Redis. Job hashes exist only for jobs in one of the sets below.
const LIVE_LISTS = ["wait", "paused", "active"];
const JOB_SETS = ["delayed", "prioritized", "waiting-children", "completed", "failed"];
const REST = ["meta", "id", "pc", "marker", "events", "stalled", "stalled-check", "limiter", "delay", "metrics:completed", "metrics:completed:data", "metrics:failed", "metrics:failed:data"];

// Redis runs a script as one step, so no job can be added between the check and the delete.
const REMOVE_IF_EMPTY = `
local lists = tonumber(ARGV[1])
local jobKeys = lists + tonumber(ARGV[2])
for i = 1, lists do
  if redis.call('LLEN', KEYS[i]) > 0 then return 0 end
end
for i = lists + 1, jobKeys do
  if redis.call('ZCARD', KEYS[i]) > 0 then return 0 end
end
redis.call('DEL', unpack(KEYS))
return 1
`;

/**
 * Removes a queue's Redis keys, only if it holds no work. Finished jobs are cleared first. Returns false and leaves the
 * queue usable when it has a job, including one added while this runs (BullMQ's `obliterate` would delete that job).
 */
export async function removeQueueIfEmpty(queue: Queue, redis: Redis): Promise<boolean> {
  const counts = await queue.getJobCounts("active", "waiting", "delayed", "paused", "prioritized", "waiting-children");
  if (Object.values(counts).some((count) => count > 0)) return false;
  await queue.clean(0, 0, "completed");
  await queue.clean(0, 0, "failed");
  const keys = [...LIVE_LISTS, ...JOB_SETS, ...REST].map((type) => queue.toKey(type));
  return (await redis.eval(REMOVE_IF_EMPTY, keys.length, ...keys, LIVE_LISTS.length, JOB_SETS.length)) === 1;
}
