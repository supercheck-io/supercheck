import { createHash, randomUUID } from "node:crypto";
import { getRedisConnection } from "./queue";
import { UNKNOWN_CLIENT_IP } from "./session-security";

// Per visitor, and per page as a ceiling on verification emails sent for one page. The page ceiling is high so an
// outage that sends many real visitors to subscribe does not lock the rest out; the per-visitor cap does the abuse work.
const CLIENT_LIMIT = 5;
// Without a trusted client IP every visitor shares one bucket, so it must be roomy.
const UNKNOWN_CLIENT_LIMIT = 100;
const PAGE_LIMIT = 300;

export async function allowStatusPageSubscription(
  ip: string,
  pageId: string,
): Promise<boolean> {
  // UUIDs match case-insensitively in Postgres, so the key must too or casing bypasses the caps.
  const page = pageId.toLowerCase();
  try {
    const redis = await getRedisConnection();
    const client = createHash("sha256").update(ip).digest("hex");
    const now = Date.now();
    const result = await redis.eval(
      `
      local keys = KEYS
      local limits = {tonumber(ARGV[3]), tonumber(ARGV[4])}
      for i, key in ipairs(keys) do
        redis.call('ZREMRANGEBYSCORE', key, 0, ARGV[1] - 600000)
        if redis.call('ZCARD', key) >= limits[i] then return 0 end
      end
      for _, key in ipairs(keys) do
        redis.call('ZADD', key, ARGV[1], ARGV[2])
        redis.call('PEXPIRE', key, 600000)
      end
      return 1
    `,
      2,
      `supercheck:status-subscribe:client:${page}:${client}`,
      `supercheck:status-subscribe:page:${page}`,
      now,
      randomUUID(),
      ip === UNKNOWN_CLIENT_IP ? UNKNOWN_CLIENT_LIMIT : CLIENT_LIMIT,
      PAGE_LIMIT,
    );
    return Number(result) === 1;
  } catch {
    return false;
  }
}
