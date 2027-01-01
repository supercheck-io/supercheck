/**
 * Report evaluation and the variable/secret runtime helpers.
 *
 * These sit on the boundary between the worker and the user's test script:
 * - `evaluatePlaywrightReport` decides pass/fail, including the flaky-retry rule
 *   where a test that failed then passed must not fail the run.
 * - `prependVariableRuntimeHelpers` is what `getVariable`/`getSecret`/`getFile`
 *   in a customer script actually execute.
 * - `redactConsoleText` decides what secrets can reach stored logs.
 *
 * Filesystem access is real here (temp directories) instead of mocked, so a
 * change to the report path layout fails these tests.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import type { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { MAX_RUN_JSON_VALUES } from '../../common/utils/run-json';
import { redactConsoleText } from '../../common/utils/secret-stream';
import {
  ExecutionService,
  NO_REPORT_ERROR,
  REPORT_UNREADABLE_ERROR,
} from './execution.service';

function createService(env: Record<string, string> = {}) {
  const configService = {
    get: (key: string, fallback?: string) => env[key] ?? fallback,
  } as unknown as ConfigService;
  const unused = () => {
    throw new Error('dependency not used by this test');
  };
  return new ExecutionService(
    configService,
    { uploadReport: unused } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

function writeResults(directory: string, report: unknown): void {
  writeFileSync(path.join(directory, 'results.json'), JSON.stringify(report));
}

function test(title: string, statuses: string[]) {
  return {
    title,
    titlePath: ['chromium', title],
    results: statuses.map((status) => ({ status })),
  };
}

describe('ExecutionService report evaluation', () => {
  it.each([true, false])(
    'preserves explicit cancellation=%s instead of inferring it from exit 137',
    async (cancelled) => {
      const execution = createService();
      Object.assign(execution, {
        containerExecutorService: {
          resolveWorkerDir: async () => '/worker',
          resolveBrowsersPath: async () => '/browsers',
        },
      });
      jest.spyOn(execution, 'executeCommandSafely' as never).mockResolvedValue({
        success: false,
        cancelled,
        error: 'Process exited with code 137',
        stdout: '',
        stderr: '',
      } as never);
      try {
        const result = await execution['executePlaywrightDirectly'](
          { scriptContent: 'test', fileName: 'test.spec.ts' },
          '/tmp/reports',
          false,
        );
        expect(result.cancelled).toBe(cancelled);
      } finally {
        execution.onModuleDestroy();
      }
    },
  );
  let service: ExecutionService;
  let directory: string;

  beforeEach(() => {
    service = createService();
    directory = mkdtempSync(path.join(tmpdir(), 'supercheck-report-'));
  });

  afterEach(() => {
    service.onModuleDestroy();
    rmSync(directory, { recursive: true, force: true });
  });

  function evaluate() {
    return service['evaluatePlaywrightReport'](directory);
  }

  it('treats a report whose tests all passed as a pass', async () => {
    writeResults(directory, {
      suites: [{ specs: [{ tests: [test('a', ['passed'])] }] }],
    });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: false,
      foundReport: true,
    });
  });

  it('treats a flaky test that passed on retry as a pass', async () => {
    writeResults(directory, {
      suites: [{ specs: [{ tests: [test('flaky', ['failed', 'passed'])] }] }],
    });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: false,
      foundReport: true,
    });
  });

  // Shapes written by Playwright's JSON reporter: `status` is its verdict, `results` the attempts.
  it.each([
    ['a known failure marked test.fail()', 'expected', ['failed'], false],
    ['a flaky test.fail()', 'flaky', ['passed', 'failed'], false],
    ['a test.fail() that passes', 'unexpected', ['passed', 'passed'], true],
    ['a test.fail() that was cut off', 'skipped', ['interrupted'], true],
  ])('judges %s by its verdict', async (_name, status, attempts, failed) => {
    writeResults(directory, {
      suites: [
        {
          specs: [
            {
              tests: [
                { ...test('a', attempts), status, expectedStatus: 'failed' },
              ],
            },
          ],
        },
      ],
    });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: failed,
      foundReport: true,
    });
  });

  it('fails the run when a test only ever failed', async () => {
    writeResults(directory, {
      suites: [
        {
          specs: [
            {
              tests: [
                test('good', ['passed']),
                test('bad', ['failed', 'failed']),
              ],
            },
          ],
        },
      ],
    });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: true,
      foundReport: true,
    });
  });

  it('stays fast when a script writes nested lists as the test name', async () => {
    let nested: unknown = 'a'.repeat(3_000_000);
    for (let i = 0; i < 2_000; i++) nested = ['b', nested];
    const report = Promise.resolve({
      suites: [
        {
          specs: [
            { tests: [{ titlePath: nested, results: [{ status: 'failed' }] }] },
          ],
        },
      ],
    });
    const start = performance.now();
    await expect(
      service['evaluatePlaywrightReport'](directory, report as never),
    ).resolves.toEqual({ hasFailures: true, foundReport: true });
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('falls back to the summary counters when no test tree is present', async () => {
    writeResults(directory, { summary: { failed: 2, passed: 10 } });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: true,
      foundReport: true,
    });
  });

  it.each([
    ['timedout', true],
    ['failed', true],
    ['passed', false],
    ['success', false],
  ])('uses the top-level status %s', async (status, expectedFailure) => {
    writeResults(directory, { status });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: expectedFailure,
      foundReport: true,
    });
  });

  it('deep-scans an unknown shape for a failed status', async () => {
    writeResults(directory, { nested: { deeper: [{ status: 'timedout' }] } });

    await expect(evaluate()).resolves.toEqual({
      hasFailures: true,
      foundReport: true,
    });
  });

  it('treats a missing report as a failure so a lost artifact cannot look green', async () => {
    await expect(evaluate()).resolves.toEqual({
      hasFailures: true,
      foundReport: false,
      reportError: NO_REPORT_ERROR,
    });
  });

  it('treats an unparseable report as a failure', async () => {
    writeFileSync(
      path.join(directory, 'results.json'),
      '<html>not json</html>',
    );

    await expect(evaluate()).resolves.toEqual({
      hasFailures: true,
      foundReport: false,
      reportError: REPORT_UNREADABLE_ERROR,
    });
  });

  it('reads the report from the extracted directory it is given', async () => {
    const nested = path.join(directory, 'report');
    mkdirSync(nested);
    writeResults(nested, { status: 'passed' });

    await expect(service['evaluatePlaywrightReport'](nested)).resolves.toEqual({
      hasFailures: false,
      foundReport: true,
    });
  });
});

describe('ExecutionService unreadable customer reports', () => {
  const parseError = () =>
    new SyntaxError('Unexpected token \'W\', "Welcome John" is not valid JSON');

  it.each([
    [
      'results.json',
      (s: ExecutionService) =>
        s['evaluatePlaywrightReport']('/tmp/r', Promise.reject(parseError())),
      /^\[Playwright Report\] Could not evaluate results at .* \(SyntaxError\)$/,
    ],
    [
      'agent summary',
      (s: ExecutionService) =>
        s['readAgentTests']('/tmp/r', null, {}, Promise.reject(parseError())),
      /^\[test\] Failed to read agent summary \(SyntaxError\)$/,
    ],
  ])(
    'logs the %s parse text only on a [run-output] line',
    async (_name, run, summary) => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const service = createService();
      try {
        await run(service);
        const lines = warnSpy.mock.calls.map(([m]) => String(m));
        expect(lines).toContainEqual(expect.stringMatching(summary));
        const quoting = lines.filter((l) => l.includes('John'));
        expect(quoting).toHaveLength(1);
        expect(quoting[0].startsWith('[run-output]')).toBe(true);
      } finally {
        // The service starts a memory-monitor interval; leaving it open fails CI's leaked-handle gate.
        service.onModuleDestroy();
        warnSpy.mockRestore();
      }
    },
  );
});

describe('ExecutionService variable and secret transport', () => {
  let service: ExecutionService;

  beforeEach(() => {
    service = createService();
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('encodes variables, secrets and file paths into separate base64 transport fields', () => {
    const env = service['buildVariableRuntimeEnv'](
      { BASE_URL: 'https://example.test' },
      { TOKEN: 's3cret' },
      { UPLOAD: 'files/upload-1.json' },
    );

    expect(Object.keys(env).sort()).toEqual([
      'SUPERCHECK_FILES_B64',
      'SUPERCHECK_SECRETS_B64',
      'SUPERCHECK_VARIABLES_B64',
    ]);
    expect(
      JSON.parse(
        Buffer.from(env.SUPERCHECK_VARIABLES_B64, 'base64').toString(),
      ),
    ).toEqual({
      BASE_URL: 'https://example.test',
    });
    expect(
      JSON.parse(Buffer.from(env.SUPERCHECK_SECRETS_B64, 'base64').toString()),
    ).toEqual({
      TOKEN: 's3cret',
    });
    expect(
      JSON.parse(Buffer.from(env.SUPERCHECK_FILES_B64, 'base64').toString()),
    ).toEqual({
      UPLOAD: 'files/upload-1.json',
    });
  });

  it('defaults every transport field to an empty map', () => {
    const env = service['buildVariableRuntimeEnv']({}, {});

    expect(
      JSON.parse(Buffer.from(env.SUPERCHECK_FILES_B64, 'base64').toString()),
    ).toEqual({});
  });

  it('round-trips secrets and ignores non-string or malformed payloads', () => {
    const env = service['buildVariableRuntimeEnv'](
      {},
      { TOKEN: 's3cret', COUNT: '2' },
    );

    expect(service['decodeRuntimeSecretsFromEnv'](env)).toEqual({
      TOKEN: 's3cret',
      COUNT: '2',
    });
    expect(
      service['decodeRuntimeSecretsFromEnv']({
        SUPERCHECK_SECRETS_B64: 'not-base64!!',
      }),
    ).toEqual({});
    expect(
      service['decodeRuntimeSecretsFromEnv']({
        SUPERCHECK_SECRETS_B64: Buffer.from('[1,2]').toString('base64'),
      }),
    ).toEqual({});
    expect(
      service['decodeRuntimeSecretsFromEnv']({
        SUPERCHECK_SECRETS_B64: Buffer.from(
          '{"TOKEN": 5, "OK": "yes"}',
        ).toString('base64'),
      }),
    ).toEqual({ OK: 'yes' });
    expect(service['decodeRuntimeSecretsFromEnv'](undefined)).toEqual({});
  });

  describe('redactConsoleText', () => {
    it('replaces every occurrence of each secret', () => {
      const redacted = redactConsoleText('token=abc and abc again', {
        TOKEN: 'abc',
      });

      expect(redacted).toBe('token=[SECRET] and [SECRET] again');
    });

    it('replaces the longest overlapping secret first', () => {
      const redacted = redactConsoleText('abcdef', {
        SHORT: 'abc',
        LONG: 'abcdef',
      });

      expect(redacted).toBe('[SECRET]');
    });

    it('handles secrets containing regular-expression metacharacters', () => {
      const redacted = redactConsoleText('value a$b.*c!', {
        TOKEN: 'a$b.*c',
      });

      expect(redacted).toBe('value [SECRET]!');
    });

    it('leaves text untouched when there is nothing to redact', () => {
      expect(redactConsoleText('plain', {})).toBe('plain');
      expect(redactConsoleText(null, { TOKEN: 'secret' })).toBe('');
      expect(redactConsoleText(undefined, { TOKEN: 'secret' })).toBe('');
      expect(redactConsoleText('plain', { EMPTY: '' })).toBe('plain');
    });
  });

  describe('runtime helpers injected into user scripts', () => {
    const baseUrlEnv = () => ({
      SUPERCHECK_VARIABLES_B64: Buffer.from(
        JSON.stringify({
          BASE_URL: 'https://example.test',
          RETRIES: '3',
          ENABLED: 'true',
          EMPTY: '',
        }),
      ).toString('base64'),
      SUPERCHECK_SECRETS_B64: Buffer.from(
        JSON.stringify({ TOKEN: 'super-secret-value', PORT: '8443' }),
      ).toString('base64'),
      SUPERCHECK_FILES_B64: Buffer.from(
        JSON.stringify({ UPLOAD: 'files/upload-1.json' }),
      ).toString('base64'),
      TMPDIR: '/tmp/supercheck-run',
    });

    function evaluateScript(body: string) {
      const previousEnv = process.env;
      process.env = { ...previousEnv, ...baseUrlEnv() };
      try {
        const context: Record<string, unknown> = {
          process,
          console: { log: () => undefined, error: () => undefined },
          Buffer,
          require: () => ({
            readFileSync: (_path: string, encoding: unknown) =>
              encoding === 'utf-8' ? 'file-contents' : undefined,
          }),
        };
        runInNewContext(service['prependVariableRuntimeHelpers'](''), context);
        return runInNewContext(body, context);
      } finally {
        process.env = previousEnv;
      }
    }

    it('keeps the line numbers of the script, and helpers that work from its first line', () => {
      const script =
        'const url = getVariable("BASE_URL");\nthrow new Error(url);';
      const prepared = service['prependVariableRuntimeHelpers'](script);
      expect(prepared.split('\n')[1]).toBe('throw new Error(url);');
      // A code frame shows three lines after the error; none of them is ours.
      expect(prepared.split('\n').slice(2, 5)).toEqual(['', '', '']);
      expect(() => evaluateScript(prepared)).toThrow('https://example.test');
    });

    it('reads plain variables with defaults and type coercion', () => {
      expect(evaluateScript('getVariable("BASE_URL")')).toBe(
        'https://example.test',
      );
      expect(evaluateScript('getVariable("MISSING")')).toBe('');
      expect(
        evaluateScript('getVariable("MISSING", { default: "fallback" })'),
      ).toBe('fallback');
      expect(evaluateScript('getVariable("RETRIES", { type: "number" })')).toBe(
        3,
      );
      expect(
        evaluateScript('getVariable("ENABLED", { type: "boolean" })'),
      ).toBe(true);
      expect(evaluateScript('getVariable("EMPTY", { type: "boolean" })')).toBe(
        false,
      );
    });

    it('throws for a required variable that is not defined', () => {
      expect(() =>
        evaluateScript('getVariable("MISSING", { required: true })'),
      ).toThrow("Required variable 'MISSING' is not defined");
    });

    it('throws when a variable cannot be converted to a number', () => {
      expect(() =>
        evaluateScript('getVariable("BASE_URL", { type: "number" })'),
      ).toThrow("Variable 'BASE_URL' cannot be converted to number");
    });

    it('reads secrets and keeps their numeric coercion separate', () => {
      expect(evaluateScript('getSecret("TOKEN")')).toBe('super-secret-value');
      expect(evaluateScript('getSecret("PORT", { type: "number" })')).toBe(
        8443,
      );
      expect(evaluateScript('getSecret("MISSING", { default: "none" })')).toBe(
        'none',
      );
      expect(() =>
        evaluateScript('getSecret("MISSING", { required: true })'),
      ).toThrow("Required secret 'MISSING' is not defined");
    });

    it('resolves file variables inside the run temp directory', () => {
      expect(evaluateScript('getFile("UPLOAD")')).toBe(
        '/tmp/supercheck-run/files/upload-1.json',
      );
      expect(evaluateScript('readFile("UPLOAD")')).toBe('file-contents');
      expect(evaluateScript('["UPLOAD", "UPLOAD"].map(readFile).join()')).toBe(
        'file-contents,file-contents',
      );
      expect(() => evaluateScript('getFile("MISSING")')).toThrow(
        "File variable 'MISSING' is not defined",
      );
    });

    it('redacts secrets from console output inside the script', () => {
      const lines: unknown[][] = [];
      const previousEnv = process.env;
      process.env = { ...previousEnv, ...baseUrlEnv() };
      try {
        const context: Record<string, unknown> = {
          process,
          console: {
            log: (...args: unknown[]) => lines.push(args),
            error: () => undefined,
          },
          Buffer,
        };
        runInNewContext(service['prependVariableRuntimeHelpers'](''), context);
        runInNewContext(
          'console.log("token=" + getSecret("TOKEN"), { nested: getSecret("TOKEN") })',
          context,
        );
      } finally {
        process.env = previousEnv;
      }

      expect(lines).toEqual([['token=[SECRET]', { nested: '[SECRET]' }]]);
    });

    it('keeps a logged Error readable while redacting its message and stack', () => {
      const lines: unknown[][] = [];
      const previousEnv = process.env;
      process.env = { ...previousEnv, ...baseUrlEnv() };
      try {
        const context: Record<string, unknown> = {
          process,
          console: {
            log: (...args: unknown[]) => lines.push(args),
            error: () => undefined,
          },
          Buffer,
        };
        runInNewContext(service['prependVariableRuntimeHelpers'](''), context);
        runInNewContext(
          'console.log(new TypeError("request failed for " + getSecret("TOKEN")))',
          context,
        );
      } finally {
        process.env = previousEnv;
      }

      const logged = lines[0][0] as Error;
      expect(logged.name).toBe('TypeError');
      expect(logged.message).toBe('request failed for [SECRET]');
      expect(logged.stack).toContain('request failed for [SECRET]');
      expect(logged.stack).not.toContain('super-secret-value');
    });

    it.each([
      ['one long secret', { TOKEN: 'super-secret-value' }],
      // A short secret also occurs inside the encoded map: replacing it first would break the map's match.
      ['a short secret too', { TOKEN: 'super-secret-value', RETRIES: '3' }],
    ])(
      'redacts the encoded secrets map when the script logs its env (%s)',
      (_name, secrets) => {
        const lines: unknown[][] = [];
        const previousEnv = process.env;
        process.env = {
          ...previousEnv,
          ...baseUrlEnv(),
          SUPERCHECK_SECRETS_B64: Buffer.from(JSON.stringify(secrets)).toString(
            'base64',
          ),
        };
        try {
          const context: Record<string, unknown> = {
            process,
            console: {
              log: (...args: unknown[]) => lines.push(args),
              error: () => undefined,
            },
            Buffer,
          };
          runInNewContext(
            service['prependVariableRuntimeHelpers'](''),
            context,
          );
          runInNewContext(
            'console.log("ENVB64=" + process.env.SUPERCHECK_SECRETS_B64)',
            context,
          );
        } finally {
          process.env = previousEnv;
        }

        expect(lines).toEqual([['ENVB64=[SECRET]']]);
      },
    );
  });
});

describe('ExecutionService per-test statuses for job runs', () => {
  const A = 'aaaaaaaa-0000-0000-0000-000000000001';
  const B = 'bbbbbbbb-0000-0000-0000-000000000002';
  let service: ExecutionService;
  let directory: string;

  beforeEach(() => {
    service = createService();
    directory = mkdtempSync(path.join(tmpdir(), 'supercheck-statuses-'));
  });

  afterEach(() => {
    service.onModuleDestroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const read = () => service['readJobTestStatuses'](directory, [A, B]);

  it('stays fast when a script writes a very long file name', async () => {
    const report = {
      suites: [
        {
          file: `${'a/'.repeat(500_000)}001-${A}.spec.ts`,
          specs: Array.from({ length: 200 }, () => ({
            tests: [test('a', ['passed'])],
          })),
        },
      ],
    };
    const start = performance.now();
    const found = await service['readJobTestStatuses'](
      directory,
      [A, B],
      Promise.resolve(report as never),
    );
    expect(Object.keys(found)).toEqual([A]);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('maps each spec file back to its test, so only the failing test is failed', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          suites: [{ specs: [{ tests: [test('a', ['failed', 'passed'])] }] }],
        },
        {
          file: `002-${B}.spec.ts`,
          specs: [{ tests: [test('b1', ['passed']), test('b2', ['failed'])] }],
        },
        {
          file: '003-unknown.spec.ts',
          specs: [{ tests: [test('x', ['failed'])] }],
        },
      ],
    });

    await expect(read()).resolves.toEqual({ [A]: 'passed', [B]: 'failed' });
  });

  it('records nothing when results.json is missing or unparseable', async () => {
    await expect(read()).resolves.toEqual({});
    writeFileSync(path.join(directory, 'results.json'), '{not json');
    await expect(read()).resolves.toEqual({});
  });

  it('records a test.fail() by the verdict, and its unexpected pass as failed', async () => {
    const knownBug = (status: string, attempts: string[]) => ({
      ...test('known bug', attempts),
      status,
      expectedStatus: 'failed',
    });
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [{ tests: [knownBug('expected', ['failed'])] }],
        },
        {
          file: `002-${B}.spec.ts`,
          specs: [{ tests: [knownBug('unexpected', ['passed', 'passed'])] }],
        },
      ],
    });

    await expect(read()).resolves.toEqual({ [A]: 'passed', [B]: 'failed' });
    await expect(
      service['readJobTestRetries'](directory, [A, B]),
    ).resolves.toEqual({
      [A]: { retries: 0, flaky: false },
      [B]: { retries: 1, flaky: false },
    });
  });

  it('records skipped when every entry is skipped; a pass or failure wins', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [
            { tests: [test('a1', ['skipped']), test('a2', ['skipped'])] },
          ],
        },
        {
          file: `002-${B}.spec.ts`,
          specs: [{ tests: [test('b1', ['skipped']), test('b2', ['passed'])] }],
        },
      ],
    });
    await expect(read()).resolves.toEqual({ [A]: 'skipped', [B]: 'passed' });
  });

  it('parses a large results.json regardless of size', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [{ tests: [test('a', ['passed'])] }],
        },
      ],
      pad: 'x'.repeat(1024 * 1024),
    });
    await expect(read()).resolves.toEqual({ [A]: 'passed' });
  });

  it('refuses a results.json that a script filled with entries, instead of loading gigabytes', async () => {
    writeFileSync(
      path.join(directory, 'results.json'),
      `{"status":"passed","pad":[${'{},'.repeat(MAX_RUN_JSON_VALUES)}0]}`,
    );
    await expect(
      service['evaluatePlaywrightReport'](directory),
    ).resolves.toEqual({
      hasFailures: true,
      foundReport: false,
      reportError: REPORT_UNREADABLE_ERROR,
    });
  });
});

describe('ExecutionService per-test retries for job runs', () => {
  const A = 'aaaaaaaa-0000-0000-0000-000000000001';
  const B = 'bbbbbbbb-0000-0000-0000-000000000002';
  let service: ExecutionService;
  let directory: string;

  beforeEach(() => {
    service = createService();
    directory = mkdtempSync(path.join(tmpdir(), 'supercheck-retries-'));
  });

  afterEach(() => {
    service.onModuleDestroy();
    rmSync(directory, { recursive: true, force: true });
  });

  const read = () => service['readJobTestRetries'](directory, [A, B]);

  it('stays fast when a script writes a very long file name', async () => {
    const report = {
      suites: [
        {
          file: `${'a/'.repeat(500_000)}001-${A}.spec.ts`,
          specs: Array.from({ length: 200 }, () => ({
            tests: [test('a', ['passed'])],
          })),
        },
      ],
    };
    const start = performance.now();
    const found = await service['readJobTestRetries'](
      directory,
      [A, B],
      Promise.resolve(report as never),
    );
    expect(Object.keys(found)).toEqual([A]);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('flags a test that passed after a retry and counts retries per test', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [{ tests: [test('a', ['failed', 'failed', 'passed'])] }],
        },
        {
          file: `002-${B}.spec.ts`,
          specs: [{ tests: [test('b', ['passed'])] }],
        },
        {
          file: '003-unknown.spec.ts',
          specs: [{ tests: [test('x', ['failed', 'passed'])] }],
        },
      ],
    });

    await expect(read()).resolves.toEqual({
      [A]: { retries: 2, flaky: true },
      [B]: { retries: 0, flaky: false },
    });
  });

  it('flags a test.fail() test that only failed as expected on a retry', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [
            {
              tests: [
                { ...test('a', ['timedOut', 'failed']), status: 'flaky' },
              ],
            },
          ],
        },
      ],
    });
    await expect(read()).resolves.toEqual({ [A]: { retries: 1, flaky: true } });
  });

  it('does not call a test that never passed flaky', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [{ tests: [test('a', ['failed', 'failed'])] }],
        },
      ],
    });

    await expect(read()).resolves.toEqual({
      [A]: { retries: 1, flaky: false },
    });
  });

  it('never calls a test flaky when another of its entries hard-failed', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [
            {
              tests: [
                test('a-chromium', ['failed', 'passed']),
                test('a-firefox', ['failed', 'failed']),
              ],
            },
          ],
        },
      ],
    });

    await expect(read()).resolves.toEqual({
      [A]: { retries: 2, flaky: false },
    });
  });

  it('writes no entry for a skipped test or one without results', async () => {
    writeResults(directory, {
      suites: [
        {
          file: `001-${A}.spec.ts`,
          specs: [{ tests: [test('skipped', ['skipped']), test('empty', [])] }],
        },
        {
          file: `002-${B}.spec.ts`,
          specs: [{ tests: [test('b', ['passed'])] }],
        },
      ],
    });

    await expect(read()).resolves.toEqual({
      [B]: { retries: 0, flaky: false },
    });
  });

  it('returns an empty object when the report is missing', async () => {
    await expect(read()).resolves.toEqual({});
  });
});
