import type { ConfigService } from '@nestjs/config';
import { ExecutionService } from './execution.service';

function timeouts(env: Record<string, string>) {
  const service = new ExecutionService(
    {
      get: (key: string, def?: string) => env[key] ?? def,
    } as unknown as ConfigService,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  service.onModuleDestroy();
  const t = service as unknown as {
    testExecutionTimeoutMs: number;
    jobExecutionTimeoutMs: number;
  };
  return [t.testExecutionTimeoutMs, t.jobExecutionTimeoutMs];
}

describe('ExecutionService timeout env parsing', () => {
  it('uses defaults when unset', () => {
    expect(timeouts({})).toEqual([5 * 60 * 1000, 60 * 60 * 1000]);
  });

  it.each(['abc', '-5', '0', '', '5m', '1.5', '300000ms'])(
    'falls back to defaults for %p',
    (bad) => {
      expect(
        timeouts({
          TEST_EXECUTION_TIMEOUT_MS: bad,
          JOB_EXECUTION_TIMEOUT_MS: bad,
        }),
      ).toEqual([5 * 60 * 1000, 60 * 60 * 1000]);
    },
  );

  it('accepts valid values', () => {
    expect(
      timeouts({
        TEST_EXECUTION_TIMEOUT_MS: '120000',
        JOB_EXECUTION_TIMEOUT_MS: '900000',
      }),
    ).toEqual([120000, 900000]);
  });
});
