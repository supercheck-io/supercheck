import { ConfigService } from '@nestjs/config';
import { buildRedisOptions } from './redis-options';

describe('buildRedisOptions', () => {
  it('keeps direct Redis compatibility when Sentinel is not configured', () => {
    const config = new ConfigService({
      REDIS_HOST: 'redis',
      REDIS_PORT: '6380',
    });
    expect(buildRedisOptions(config)).toMatchObject({
      host: 'redis',
      port: 6380,
    });
  });

  it('uses all configured Sentinel identities and the named master', () => {
    const config = new ConfigService({
      REDIS_SENTINELS: 'sentinel-0:26379,sentinel-1:26379,sentinel-2:26379',
      REDIS_SENTINEL_MASTER: 'mymaster',
      REDIS_PASSWORD: 'secret',
    });
    expect(buildRedisOptions(config)).toMatchObject({
      sentinels: [
        { host: 'sentinel-0', port: 26379 },
        { host: 'sentinel-1', port: 26379 },
        { host: 'sentinel-2', port: 26379 },
      ],
      name: 'mymaster',
      password: 'secret',
    });
  });

  it('reconnects through Sentinel and resends a command a read-only replica rejected', () => {
    const sentinelOptions = buildRedisOptions(
      new ConfigService({ REDIS_SENTINELS: 'sentinel-0:26379' }),
    );
    const { reconnectOnError } = sentinelOptions;
    expect(
      reconnectOnError?.(
        new Error("READONLY You can't write against a read only replica."),
      ),
    ).toBe(2);
    expect(reconnectOnError?.(new Error('NOSCRIPT'))).toBe(false);
    // The ready check is where ioredis rejects a Sentinel-resolved node that is not the master.
    expect(sentinelOptions.enableReadyCheck).toBe(true);
  });

  it('does not enable the ready check without Sentinel: a standalone node has no role to verify', () => {
    expect(buildRedisOptions(new ConfigService({})).enableReadyCheck).toBe(
      false,
    );
  });

  it('never resends on READONLY without Sentinel: it would reconnect to the same replica forever', () => {
    const { reconnectOnError } = buildRedisOptions(new ConfigService({}));
    expect(reconnectOnError?.(new Error('READONLY'))).toBe(false);
  });

  it('fails closed for malformed Sentinel endpoints', () => {
    const config = new ConfigService({ REDIS_SENTINELS: 'missing-port' });
    expect(() => buildRedisOptions(config)).toThrow('Invalid REDIS_SENTINELS');
  });
});
