import { ConfigService } from '@nestjs/config';
import type { RedisOptions } from 'ioredis';

function parseSentinels(
  value: string | undefined,
): Array<{ host: string; port: number }> {
  if (!value) return [];
  return value.split(',').map((entry) => {
    const trimmed = entry.trim();
    const separator = trimmed.lastIndexOf(':');
    const host = trimmed.slice(0, separator);
    const port = Number(trimmed.slice(separator + 1));
    if (
      separator <= 0 ||
      !host ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      throw new Error(`Invalid REDIS_SENTINELS entry: ${trimmed}`);
    }
    return { host, port };
  });
}

type QueueRedisOptions = RedisOptions & {
  retryStrategy?: NonNullable<RedisOptions['retryStrategy']>;
};

/** Builds one failover-safe Redis configuration for BullMQ and direct clients. */
export function buildRedisOptions(
  config: ConfigService,
  overrides: Partial<QueueRedisOptions> = {},
): QueueRedisOptions {
  const sentinels = parseSentinels(config.get<string>('REDIS_SENTINELS'));
  const tlsEnabled =
    config.get<string>('REDIS_TLS_ENABLED', 'false') === 'true';
  return {
    ...(sentinels.length > 0
      ? {
          sentinels,
          name: config.get<string>('REDIS_SENTINEL_MASTER', 'mymaster'),
          sentinelPassword:
            config.get<string>('REDIS_SENTINEL_PASSWORD') || undefined,
          sentinelRetryStrategy: (attempt: number) =>
            Math.min(attempt * 250, 3000),
        }
      : {
          host: config.get<string>('REDIS_HOST', 'localhost'),
          port: Number(config.get<string>('REDIS_PORT', '6379')),
        }),
    password: config.get<string>('REDIS_PASSWORD') || undefined,
    username: config.get<string>('REDIS_USERNAME') || undefined,
    maxRetriesPerRequest: null,
    // The ready check is where ioredis confirms a Sentinel-resolved node really is the master (INFO role);
    // with it off, a reconnect that lands on a replica is kept and every write fails with READONLY.
    // Sentinel only: a standalone connector never checks the role, so there INFO would just be a new
    // way to fail to connect (a renamed INFO or a Redis-compatible server without it).
    enableReadyCheck: sentinels.length > 0,
    connectTimeout: 10000,
    // Idle sockets get TCP keepalive probes (about 11 min on Linux defaults); the consumer watchdog covers the rest.
    keepAlive: 10000,
    retryStrategy: (attempt: number) => Math.min(attempt * 250, 3000),
    // A connection left on a demoted master gets READONLY for every write while PING still works, so the consumer
    // watchdog never notices. Reconnect (through Sentinel, to the current master) and resend the rejected command.
    // Sentinel only: a standalone host reconnects to the same node, so resending would loop forever.
    reconnectOnError: (error: Error) =>
      sentinels.length > 0 && error.message.includes('READONLY') ? 2 : false,
    ...(tlsEnabled && {
      tls: {
        rejectUnauthorized:
          config.get<string>('REDIS_TLS_REJECT_UNAUTHORIZED', 'true') !==
          'false',
      },
    }),
    ...overrides,
  };
}
