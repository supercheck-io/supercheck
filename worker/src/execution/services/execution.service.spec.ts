// Mock execa before any imports that use it
jest.mock('execa', () => ({
  execa: jest.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
}));

// Mock child_process
jest.mock('child_process', () => ({
  spawn: jest.fn(),
  execSync: jest.fn(),
}));

// Mock fs/promises
jest.mock('fs/promises', () => ({
  readFile: jest.fn().mockResolvedValue(''),
  writeFile: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
  rm: jest.fn().mockResolvedValue(undefined),
  readdir: jest.fn().mockResolvedValue([]),
  stat: jest.fn().mockResolvedValue({ isDirectory: () => false }),
  access: jest.fn().mockResolvedValue(undefined),
}));

// Mock fs sync
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    existsSync: jest.fn().mockReturnValue(true),
  };
});

import {
  ExecutionService,
  getContentType,
  testsNotRunError,
  isWindows,
} from './execution.service';
import { redactConsoleText } from '../../common/utils/secret-stream';
import { LIMITED_RUN_OVERHEAD_MS } from './execution-admission.service';

describe('ExecutionService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('isWindows', () => {
    // Tests platform detection for conditional behavior
    it('should return a boolean indicating the platform', () => {
      expect(typeof isWindows).toBe('boolean');
    });
  });

  describe('getContentType', () => {
    // Tests MIME type mapping for report serving - critical for browser rendering

    it('should return text/html for .html files', () => {
      // HTML files must be served with correct MIME type for browser rendering
      expect(getContentType('/path/to/report.html')).toBe('text/html');
      expect(getContentType('index.HTML')).toBe('text/html');
    });

    it('should return text/css for .css files', () => {
      // CSS files need correct MIME type for styling to work
      expect(getContentType('/styles/main.css')).toBe('text/css');
    });

    it('should return application/javascript for .js files', () => {
      // JavaScript files must have correct MIME type for execution
      expect(getContentType('/scripts/app.js')).toBe('application/javascript');
    });

    it('should return application/json for .json files', () => {
      // JSON files need proper MIME type for API responses
      expect(getContentType('data.json')).toBe('application/json');
    });

    it('should return image/png for .png files', () => {
      // PNG screenshots from Playwright tests
      expect(getContentType('screenshot.png')).toBe('image/png');
    });

    it('should return image/jpeg for .jpg and .jpeg files', () => {
      // JPEG images should both map to same MIME type
      expect(getContentType('photo.jpg')).toBe('image/jpeg');
      expect(getContentType('photo.jpeg')).toBe('image/jpeg');
    });

    it('should return image/gif for .gif files', () => {
      expect(getContentType('animation.gif')).toBe('image/gif');
    });

    it('should return image/svg+xml for .svg files', () => {
      // SVG icons in reports
      expect(getContentType('icon.svg')).toBe('image/svg+xml');
    });

    it('should return text/plain for .txt files', () => {
      expect(getContentType('logs.txt')).toBe('text/plain');
    });

    it('should return application/octet-stream for unknown extensions', () => {
      // Unknown file types should get generic binary MIME type
      expect(getContentType('file.xyz')).toBe('application/octet-stream');
      expect(getContentType('file.bin')).toBe('application/octet-stream');
      expect(getContentType('noextension')).toBe('application/octet-stream');
    });

    it('should handle paths with multiple dots correctly', () => {
      // Edge case: files with multiple dots should use last extension
      expect(getContentType('report.test.html')).toBe('text/html');
      expect(getContentType('data.backup.json')).toBe('application/json');
    });

    it('should be case-insensitive for extensions', () => {
      // Extensions should work regardless of case
      expect(getContentType('FILE.HTML')).toBe('text/html');
      expect(getContentType('FILE.Json')).toBe('application/json');
      expect(getContentType('FILE.PNG')).toBe('image/png');
    });
  });

  it.each([
    'const browser = await chromium.launch();\nconst context = await browser.newContext();',
    'await context.tracing.start({ screenshots: true });',
  ])('runs a script exactly as it was written: %s', (script) => {
    const service = Object.create(ExecutionService.prototype) as {
      prepareSingleTest(id: string, script: string): { scriptContent: string };
    };
    expect(
      service.prepareSingleTest('test-1', script).scriptContent.trim(),
    ).toBe(script);
  });

  it('names at most five tests that did not run', () => {
    expect(testsNotRunError(['a', 'b'])).toBe(
      'No test found in the script of: a, b',
    );
    expect(testsNotRunError(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe(
      'No test found in the script of: a, b, c, d, e and 2 more',
    );
    expect(testsNotRunError(['two\nlines'])).toBe(
      'No test found in the script of: two lines',
    );
  });
});

describe('Playwright console publication', () => {
  it('forwards redacted transport chunks on the run console channel without changing execution results', async () => {
    const service = Object.create(
      ExecutionService.prototype,
    ) as ExecutionService;
    const publish = jest.fn().mockResolvedValue(1);
    Object.assign(service, {
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      redisService: { getClient: () => ({ publish }) },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        executeInContainer: async (
          _path: unknown,
          _args: unknown,
          options: { onStdoutChunk: (chunk: string) => Promise<void> },
        ) => {
          await options.onStdoutChunk('hello private-');
          await options.onStdoutChunk('token world');
          return {
            success: true,
            stdout: 'hello private-token world',
            stderr: '',
            duration: 100,
          };
        },
      },
    });
    const result = await service['executeCommandSafely'](
      'npx',
      ['playwright', 'test'],
      {
        runId: 'run-1',
        inlineScriptContent: 'test()',
        env: {
          SUPERCHECK_SECRETS_B64: Buffer.from(
            JSON.stringify({ TOKEN: 'private-token' }),
          ).toString('base64'),
        },
      },
    );
    expect(publish.mock.calls.map((call: string[]) => call[1]).join('')).toBe(
      'hello [SECRET] world',
    );
    expect(
      publish.mock.calls.every(
        (call: string[]) => call[0] === 'k6:run:run-1:console',
      ),
    ).toBe(true);
    expect(result.success).toBe(true);
    expect(result.stdout).toBe('hello [SECRET] world');
  });

  it('publishes a bounded amount for a script that never stops printing', async () => {
    const service = Object.create(
      ExecutionService.prototype,
    ) as ExecutionService;
    const publish = jest.fn().mockResolvedValue(1);
    Object.assign(service, {
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      redisService: { getClient: () => ({ publish }) },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        executeInContainer: async (
          _path: unknown,
          _args: unknown,
          options: { onStdoutChunk: (chunk: string) => Promise<void> },
        ) => {
          for (let i = 0; i < 20; i++)
            await options.onStdoutChunk('x'.repeat(1024 * 1024));
          return { success: true, stdout: '', stderr: '', duration: 100 };
        },
      },
    });
    await service['executeCommandSafely']('npx', ['playwright', 'test'], {
      runId: 'run-1',
      inlineScriptContent: 'test()',
    });
    expect(publish).toHaveBeenCalledTimes(10);
  });
});

describe('single Playwright execution outcome', () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'requires executor success even with a passing report (monitor=%s, runner=%s)',
    async (monitor, runnerSuccess) => {
      const service = Object.create(
        ExecutionService.prototype,
      ) as ExecutionService;
      const storeReportMetadata = jest.fn().mockResolvedValue(undefined);
      Object.assign(service, {
        logger: {
          log: jest.fn(),
          debug: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        },
        activeExecutions: new Map(),
        maxConcurrentExecutions: 1,
        dbService: { storeReportMetadata },
        cancellationService: {
          isCancelled: jest.fn().mockResolvedValue(false),
        },
        reportUploadService: {
          uploadReport: jest
            .fn()
            .mockResolvedValue({ success: true, reportUrl: 'report' }),
        },
        prepareFileVariables: jest
          .fn()
          .mockResolvedValue({ additionalFiles: {}, filePaths: {} }),
        _executePlaywrightNativeRunner: jest.fn().mockResolvedValue({
          success: runnerSuccess,
          error: runnerSuccess ? null : 'OOMKilled',
          stdout: '',
          stderr: '',
        }),
        evaluatePlaywrightReport: jest
          .fn()
          .mockResolvedValue({ hasFailures: false }),
      });
      Object.assign(service, {
        admissionService: {
          run: (
            _org: unknown,
            _id: unknown,
            _kind: unknown,
            _timeout: unknown,
            callback: (value: undefined) => unknown,
          ) => callback(undefined),
        },
      });
      const result = await service.runSingleTest(
        { testId: 'test-1', runId: 'run-1', code: "test('x', () => {})" },
        true,
        monitor,
      );
      expect(result.success).toBe(runnerSuccess);
      expect(result.error).toBe(runnerSuccess ? null : 'OOMKilled');
      expect(storeReportMetadata).toHaveBeenLastCalledWith(
        expect.objectContaining({
          status: runnerSuccess ? 'passed' : 'failed',
          entityId: monitor ? expect.stringMatching(/^test-1-/) : 'run-1',
          reportPath: monitor
            ? expect.stringMatching(/^test-1-.*\/report$/)
            : 'run-1/report',
        }),
      );
    },
  );

  it('gives a limited Playwright pod time beyond its reservation to start and export reports', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (...args: unknown[]) => Promise<unknown>;
    };
    const executeCommandSafely = jest
      .fn()
      .mockRejectedValue(new Error('stop after capturing options'));
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => undefined,
      },
      executeCommandSafely,
    });
    const expiresAt = new Date(Date.now() + 3_600_000);
    await service
      .executePlaywrightDirectly(
        { scriptContent: 'test()', fileName: 'a.spec.ts' },
        '/tmp/reports',
        false,
        undefined,
        'run-1',
        undefined,
        {
          runId: 'run-1',
          organizationId: 'org',
          ownerToken: 'owner',
          limited: true,
          reservedMs: 60_000,
          expiresAt,
        },
      )
      .catch(() => undefined);
    const options = executeCommandSafely.mock.calls[0]?.[2] as
      | { timeout: number; hardDeadlineMs: number; expiresAtMs: number }
      | undefined;
    expect(options).toBeDefined();
    expect(options!.timeout).toBe(60_000 + LIMITED_RUN_OVERHEAD_MS);
    expect(options!.hardDeadlineMs).toBe(options!.timeout);
    expect(options!.expiresAtMs).toBe(expiresAt.getTime());
  });

  it.each([
    {
      name: 'the Playwright limit for the whole run',
      container: { error: 'exit code 1', stdout: '1 failed\n2 did not run' },
      report: {
        errors: [
          {
            message:
              '\u001b[31mTimed out waiting 300s for the test suite to run\u001b[39m',
          },
        ],
      },
      expected: { timedOut: true, error: 'Execution timed out after 300000ms' },
    },
    {
      name: 'the pod deadline',
      container: {
        error: 'Execution timed out after 3600000ms',
        timedOut: true,
      },
      report: undefined,
      expected: {
        timedOut: true,
        error: 'Execution timed out after 3600000ms',
      },
    },
    {
      name: 'a test that only prints the timeout text',
      container: {
        error: 'exit code 1',
        stdout: 'Timed out waiting 300s for the test suite to run',
      },
      report: { errors: [] },
      expected: {
        timedOut: false,
        error: 'Script execution failed. See the report for details.',
      },
    },
  ])('tells a timeout from a failure: $name', async (example) => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (...args: unknown[]) => Promise<unknown>;
    };
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => undefined,
        executeInContainer: async () => ({
          success: false,
          stdout: '',
          stderr: '',
          duration: 1,
          ...example.container,
        }),
      },
      loadPlaywrightReport: async () => {
        if (!example.report) throw new Error('ENOENT');
        return example.report;
      },
    });

    await expect(
      service.executePlaywrightDirectly(
        { scriptContent: 'test()', fileName: 'a.spec.ts' },
        '/tmp/reports',
        true,
      ),
    ).resolves.toMatchObject({ success: false, ...example.expected });
  });

  it('masks an encoded secret in the stored output, the error and the live console', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executeCommandSafely: (...args: unknown[]) => Promise<unknown>;
    };
    const live: string[] = [];
    Object.assign(service, {
      logger: { log: jest.fn(), debug: jest.fn(), error: jest.fn() },
      redisService: {
        getClient: () => ({
          publish: async (_channel: string, text: string) => live.push(text),
        }),
      },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        executeInContainer: async (
          _script: unknown,
          _command: unknown,
          options: { onStdoutChunk: (chunk: string) => Promise<void> },
        ) => {
          await options.onStdoutChunk('GET /?t=p%40ss');
          await options.onStdoutChunk('%2Fword\n');
          return {
            success: false,
            stdout: 'GET /?t=p%40ss%2Fword\np%40ss',
            stdoutTruncated: true,
            stderr: 'Basic cEBzcy93b3Jk',
            error: 'p@ss\u001b[31m/word',
            duration: 1,
          };
        },
      },
    });
    const result = await service.executeCommandSafely('npx', [], {
      runId: 'run-1',
      inlineScriptContent: 'test()',
      env: {
        SUPERCHECK_SECRETS_B64: Buffer.from(
          JSON.stringify({ PASSWORD: 'p@ss/word' }),
        ).toString('base64'),
      },
    });
    expect(result).toMatchObject({
      // The start of a secret at the cut is dropped.
      stdout: 'GET /?t=[SECRET]\n\n[Supercheck output truncated at 10 MiB]\n',
      stderr: 'Basic [SECRET]',
      error: '[SECRET]\u001b[0m',
    });
    expect(live.join('')).toBe('GET /?t=[SECRET]\n');
  });

  it('passes a timeout on to the job result', async () => {
    const service = Object.create(
      ExecutionService.prototype,
    ) as ExecutionService;
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      activeExecutions: new Map(),
      maxConcurrentExecutions: 1,
      dbService: {
        storeReportMetadata: jest.fn().mockResolvedValue(undefined),
        mergeRunMetadata: jest.fn().mockResolvedValue(undefined),
      },
      cancellationService: { isCancelled: jest.fn().mockResolvedValue(false) },
      s3Service: { getBaseUrlForEntity: () => 'http://s3/run-1' },
      variableResolverService: {
        resolveProjectVariables: jest
          .fn()
          .mockResolvedValue({ variables: {}, secrets: {}, files: {} }),
      },
      reportUploadService: {
        uploadReport: jest
          .fn()
          .mockResolvedValue({ success: true, reportUrl: 'report' }),
      },
      admissionService: {
        run: (
          _org: unknown,
          _id: unknown,
          _kind: unknown,
          _timeout: unknown,
          callback: (value: undefined) => unknown,
        ) => callback(undefined),
      },
      prepareFileVariables: jest
        .fn()
        .mockResolvedValue({ additionalFiles: {}, filePaths: {} }),
      _executePlaywrightNativeRunner: jest.fn().mockResolvedValue({
        success: false,
        timedOut: true,
        error: 'Execution timed out after 300000ms',
        stdout: '',
        stderr: '',
      }),
    });

    await expect(
      service.runJob({
        jobId: 'job-1',
        runId: 'run-1',
        testScripts: [
          { id: 'test-1', name: 'a', script: "test('x', () => {})" },
        ],
      } as Parameters<ExecutionService['runJob']>[0]),
    ).resolves.toMatchObject({
      success: false,
      timedOut: true,
      error: 'Execution timed out after 300000ms',
    });
  });

  it('does not count job tests that never ran as passed', async () => {
    const service = Object.create(
      ExecutionService.prototype,
    ) as ExecutionService;
    const entry = (status: string, expectedStatus: string, ran?: string) => ({
      status,
      expectedStatus,
      results: ran ? [{ status: ran }] : [],
    });
    const suite = (id: string, ...tests: unknown[]) => ({
      file: `001-${id}.spec.ts`,
      specs: [{ tests }],
    });
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      activeExecutions: new Map(),
      maxConcurrentExecutions: 1,
      dbService: {
        storeReportMetadata: jest.fn().mockResolvedValue(undefined),
        mergeRunMetadata: jest.fn().mockResolvedValue(undefined),
      },
      cancellationService: { isCancelled: jest.fn().mockResolvedValue(false) },
      s3Service: { getBaseUrlForEntity: () => 'http://s3/run-1' },
      variableResolverService: {
        resolveProjectVariables: jest
          .fn()
          .mockResolvedValue({ variables: {}, secrets: {}, files: {} }),
      },
      reportUploadService: {
        uploadReport: jest
          .fn()
          .mockResolvedValue({ success: true, reportUrl: 'report' }),
      },
      admissionService: {
        run: (
          _org: unknown,
          _id: unknown,
          _kind: unknown,
          _timeout: unknown,
          callback: (value: undefined) => unknown,
        ) => callback(undefined),
      },
      prepareFileVariables: jest
        .fn()
        .mockResolvedValue({ additionalFiles: {}, filePaths: {} }),
      // Playwright stops the run after a few failures; the rest is reported as skipped.
      _executePlaywrightNativeRunner: jest.fn().mockResolvedValue({
        success: false,
        error: '1 failed',
        stdout: '',
        stderr: '',
      }),
      loadPlaywrightReport: async () => ({
        suites: [
          suite('passed', entry('expected', 'passed', 'passed')),
          suite('failed', entry('unexpected', 'passed', 'failed')),
          suite('skipped-by-script', entry('skipped', 'skipped', 'skipped')),
          suite('never-ran', entry('skipped', 'passed')),
          suite(
            'partly-ran',
            entry('expected', 'passed', 'passed'),
            entry('skipped', 'passed'),
          ),
        ],
      }),
    });

    const result = await service.runJob({
      jobId: 'job-1',
      runId: 'run-1',
      testScripts: [
        'passed',
        'failed',
        'skipped-by-script',
        'never-ran',
        'partly-ran',
      ].map((id) => ({ id, name: id, script: "test('x', () => {})" })),
    } as Parameters<ExecutionService['runJob']>[0]);

    expect(
      Object.fromEntries(
        result.results.map((test) => [test.testId, test.success]),
      ),
    ).toEqual({
      passed: true,
      failed: false,
      'skipped-by-script': true,
      'never-ran': false,
      'partly-ran': false,
    });
  });

  it('keeps the whole first error line, so a secret late in a long line is still redacted whole', async () => {
    const secret = 'sk-live-0123456789abcdef';
    const message = `${'x'.repeat(190)} ${secret} tail`;
    const service = Object.create(ExecutionService.prototype) as unknown as {
      playwrightFailures: (dir: string) => Promise<string[]>;
    };
    Object.assign(service, {
      loadPlaywrightReport: async () => ({
        suites: [
          {
            title: 'a.spec.ts',
            specs: [
              {
                title: 'login',
                tests: [
                  {
                    status: 'unexpected',
                    results: [{ status: 'failed', errors: [{ message }] }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    const [reason] = await service.playwrightFailures('/tmp/reports');
    expect(reason).toBe(`login: ${message}`);
    expect(redactConsoleText(reason, { TOKEN: secret })).not.toContain(
      secret.slice(0, 8),
    );
  });

  it('redacts a secret with several lines before it keeps the first line of an error', async () => {
    const pem = '-----BEGIN KEY-----\nabc1234\n-----END KEY-----';
    const colored = 'first\u001b[31mpart\nsecond part';
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (
        ...args: unknown[]
      ) => Promise<{ error: string | null }>;
    };
    const blobOf = (secret: string) =>
      Buffer.from(JSON.stringify({ SHORT: '31', KEY: secret })).toString(
        'base64',
      );
    const run = (stdout: string, secret: string, shown: string) => {
      Object.assign(service, {
        logger: { log: jest.fn(), debug: jest.fn() },
        containerExecutorService: {
          resolveWorkerDir: async () => '/worker',
          resolveBrowsersPath: async () => undefined,
        },
        executeCommandSafely: async () => ({
          success: false,
          stdout,
          stderr: '',
        }),
        loadPlaywrightReport: async () => ({
          suites: [
            {
              title: 'a.spec.ts',
              specs: [
                {
                  title: 'login',
                  tests: [
                    {
                      status: 'unexpected',
                      results: [
                        {
                          status: 'failed',
                          error: { message: `Error: got ${shown} back` },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      return service.executePlaywrightDirectly(
        { scriptContent: 'test()', fileName: 'a.spec.ts' },
        '/tmp/reports',
        false,
        undefined,
        'run-1',
        {
          SUPERCHECK_SECRETS_B64: blobOf(secret),
        },
      );
    };
    for (const stdout of ['', '1 failed\n', 'Running 1 test\n'])
      for (const [secret, shown] of [
        [pem, pem],
        [pem, JSON.stringify(pem).slice(1, -1)],
        [pem, encodeURIComponent(pem)],
        // Secrets shorter than the report's own limit.
        ['a"\nb', 'a\\"\\nb'],
        ['a&b!c', encodeURIComponent('a&b!c')],
        ['a&b!c', 'a&amp;b!c'],
        ['a&b!c', Buffer.from('a&b!c').toString('base64')],
        // Colour codes inside the secret, and inside its text only (SHORT is part of the code).
        [colored, colored],
        ['alpha-token\nomega', 'alpha\u001b[31m-token\nomega'],
        ['alpha-token\nomega', 'alpha\u001b[2K-to\u001b[?25lken\nomega'],
        // As many codes in a row as live output looks past, and one more.
        ['private-token', `private-${'\u001b[31m'.repeat(25)}token`],
        ['private-token', `private-${'\u001b[31m'.repeat(26)}token`],
        // Starts inside another secret (SHORT), which must not hide its beginning.
        ['1-private\nomega', '31-private\nomega'],
      ]) {
        const { error } = await run(stdout, secret, shown);
        expect(error).toBe(
          `${stdout.startsWith('1 failed') ? '1 failed. ' : ''}First failure: login: Error: got [SECRET] back. See the report for details.`,
        );
      }
    // The variable that carries all secrets, URL-encoded.
    expect(blobOf(pem)).toMatch(/=$/);
    const { error } = await run('', pem, encodeURIComponent(blobOf(pem)));
    expect(error).toBe(
      'First failure: login: Error: got [SECRET] back. See the report for details.',
    );
  });

  it('reads the failure count from output that holds a very long number', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (
        ...args: unknown[]
      ) => Promise<{ error: string | null }>;
    };
    Object.assign(service, {
      logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn() },
      containerExecutorService: {
        resolveWorkerDir: () => Promise.resolve('/worker'),
        resolveBrowsersPath: () => Promise.resolve('/browsers'),
      },
      loadPlaywrightReport: () =>
        Promise.reject(Object.assign(new Error('none'), { code: 'ENOENT' })),
      executeCommandSafely: jest.fn().mockResolvedValue({
        success: false,
        stdout: `${'1'.repeat(150_000)}\n  12 failed\n`,
        stderr: '',
      }),
    });
    const startedAt = Date.now();
    const { error } = await service.executePlaywrightDirectly(
      { scriptContent: 'test()', fileName: 'a.spec.ts' },
      '/tmp/no-report-here',
      false,
    );
    expect(error).toBe('12 failed. See the report for details.');
    // It took 7 s and blocked every other run on the worker.
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('stops a single test at its limit inside Playwright and leaves uncharged time to export the report', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (
        ...args: unknown[]
      ) => Promise<{ billableMs: number }>;
    };
    const executeCommandSafely = jest
      .fn()
      .mockResolvedValue({ success: true, stdout: '', billableMs: 309_000 });
    Object.assign(service, {
      logger: { log: jest.fn(), debug: jest.fn() },
      testExecutionTimeoutMs: 300_000,
      jobExecutionTimeoutMs: 3_600_000,
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => undefined,
      },
      executeCommandSafely,
    });
    const run = (isJob: boolean) =>
      service.executePlaywrightDirectly(
        { scriptContent: 'test()', fileName: 'a.spec.ts' },
        '/tmp/reports',
        isJob,
      );
    const single = await run(false);
    const job = await run(true);
    const [first, second] = executeCommandSafely.mock.calls.map(
      (call: unknown[]) =>
        call[2] as { timeout: number; env: Record<string, string> },
    );
    expect(first.env.PLAYWRIGHT_GLOBAL_TIMEOUT_MS).toBe('300000');
    expect(first.timeout).toBeGreaterThan(300_000);
    expect(single.billableMs).toBe(300_000);
    expect(second.env).not.toHaveProperty('PLAYWRIGHT_GLOBAL_TIMEOUT_MS');
    expect(second.timeout).toBe(3_600_000);
    expect(job.billableMs).toBe(309_000);
  });

  it('names up to three failing tests, once each, in report order', async () => {
    const spec = (title: string, projects = 1) => ({
      title,
      tests: Array.from({ length: projects }, () => ({
        status: 'unexpected',
        results: [
          { status: 'failed', error: { message: `Error: ${title} broke` } },
        ],
      })),
    });
    const service = Object.create(ExecutionService.prototype) as unknown as {
      playwrightFailures: (dir: string) => Promise<string[]>;
    };
    Object.assign(service, {
      loadPlaywrightReport: async () => ({
        suites: [
          {
            title: 'a.spec.ts',
            specs: ['one', 'two', 'three', 'four'].map((t, i) =>
              spec(t, i ? 1 : 2),
            ),
          },
        ],
      }),
    });
    await expect(service.playwrightFailures('/tmp/reports')).resolves.toEqual([
      'one: Error: one broke',
      'two: Error: two broke',
      'three: Error: three broke',
    ]);
  });

  it('shortens a very long name and error after it hides secrets', async () => {
    const secret = 'topsecret-value';
    const service = Object.create(ExecutionService.prototype) as unknown as {
      playwrightFailures: (
        dir: string,
        env: Record<string, string>,
      ) => Promise<string[]>;
    };
    Object.assign(service, {
      loadPlaywrightReport: async () => ({
        suites: [
          {
            title: 'a.spec.ts',
            specs: [
              {
                title: 't'.repeat(100_000),
                tests: [
                  {
                    results: [
                      {
                        status: 'failed',
                        error: {
                          message: `${'x'.repeat(990)}${secret}${'x'.repeat(100_000)}`,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    const [reason] = await service.playwrightFailures('/tmp/reports', {
      SUPERCHECK_SECRETS_B64: Buffer.from(
        JSON.stringify({ KEY: secret }),
      ).toString('base64'),
    });
    expect(reason.length).toBeLessThan(2_100);
    expect(reason).not.toContain('topsecret');
  });

  it('stays fast on many failing tests with a long blank name', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      playwrightFailures: (dir: string) => Promise<string[]>;
    };
    const failing = { tests: [{ results: [{ status: 'failed' }] }] };
    Object.assign(service, {
      loadPlaywrightReport: async () => ({
        suites: [
          {
            title: 'a.spec.ts',
            suites: [
              { title: ' '.repeat(1_000_000), specs: Array(200).fill(failing) },
            ],
          },
        ],
      }),
    });
    const start = performance.now();
    await expect(service.playwrightFailures('/tmp/reports')).resolves.toEqual([
      'Unnamed test',
      'Unnamed test',
      'Unnamed test',
    ]);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('names the first failing test and its error from results.json, without ANSI codes', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (
        ...args: unknown[]
      ) => Promise<{ error: string | null }>;
      loadPlaywrightReport: () => Promise<unknown>;
    };
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => undefined,
      },
      executeCommandSafely: jest.fn().mockResolvedValue({
        success: false,
        stdout: '1 failed\n',
        stderr: '',
      }),
      loadPlaywrightReport: async () => ({
        suites: [
          {
            title: 'a.spec.ts',
            specs: [
              {
                title: 'passes',
                tests: [
                  { status: 'expected', results: [{ status: 'passed' }] },
                ],
              },
              {
                title: 'checkout',
                tests: [
                  {
                    status: 'unexpected',
                    results: [
                      {
                        status: 'failed',
                        error: {
                          message:
                            '\u001b[31mError: expect(received).toBe(expected)\u001b[39m\n\nExpected: 200\nReceived: 500',
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    const result = await service.executePlaywrightDirectly(
      { scriptContent: 'test()', fileName: 'a.spec.ts' },
      '/tmp/reports',
      false,
      undefined,
      'run-1',
    );
    expect(result.error).toMatch(
      /^1 failed\. First failure: checkout: Error: expect\(received\)\.toBe\(expected\)\. See the report for details\.$/,
    );
    expect(result.error).not.toContain('\u001b');
  });

  it.each(['', 'Running 2 tests using 1 worker\n'])(
    'says why from the report when the runner output has no summary (%j)',
    async (stdout) => {
      const service = Object.create(ExecutionService.prototype) as unknown as {
        executePlaywrightDirectly: (
          ...args: unknown[]
        ) => Promise<{ error: string | null }>;
        loadPlaywrightReport: () => Promise<unknown>;
      };
      Object.assign(service, {
        logger: {
          log: jest.fn(),
          debug: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        },
        containerExecutorService: {
          resolveWorkerDir: async () => '/worker',
          resolveBrowsersPath: async () => undefined,
        },
        executeCommandSafely: jest.fn().mockResolvedValue({
          success: false,
          stdout,
          stderr: '',
        }),
        loadPlaywrightReport: async () => ({
          suites: [
            {
              title: 'a.spec.ts',
              specs: [
                {
                  title: 'passes',
                  tests: [
                    { status: 'expected', results: [{ status: 'passed' }] },
                  ],
                },
                {
                  title: 'checkout',
                  tests: [
                    {
                      status: 'unexpected',
                      results: [
                        {
                          status: 'failed',
                          error: {
                            message:
                              '\u001b[31mError: expect(received).toBe(expected)\u001b[39m\n\nExpected: 200\nReceived: 500',
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      const result = await service.executePlaywrightDirectly(
        { scriptContent: 'test()', fileName: 'a.spec.ts' },
        '/tmp/reports',
        false,
        undefined,
        'run-1',
      );
      expect(result.error).toMatch(
        /^First failure: checkout: Error: expect\(received\)\.toBe\(expected\)\. See the report for details\.$/,
      );
    },
  );

  it('lists several failing tests when more than one failed', async () => {
    const service = Object.create(ExecutionService.prototype) as unknown as {
      executePlaywrightDirectly: (
        ...args: unknown[]
      ) => Promise<{ error: string | null }>;
    };
    const failing = (title: string) => ({
      title,
      tests: [
        {
          status: 'unexpected',
          results: [
            { status: 'failed', error: { message: `Error: ${title}` } },
          ],
        },
      ],
    });
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      containerExecutorService: {
        resolveWorkerDir: async () => '/worker',
        resolveBrowsersPath: async () => undefined,
      },
      executeCommandSafely: jest.fn().mockResolvedValue({
        success: false,
        stdout: '2 failed\n',
        stderr: '',
      }),
      loadPlaywrightReport: async () => ({
        suites: [
          {
            title: 'a.spec.ts',
            specs: [failing('login'), failing('checkout')],
          },
        ],
      }),
    });
    const result = await service.executePlaywrightDirectly(
      { scriptContent: 'test()', fileName: 'a.spec.ts' },
      '/tmp/reports',
      false,
      undefined,
      'run-1',
    );
    expect(result.error).toBe(
      '2 failed. Failures: login: Error: login; checkout: Error: checkout. See the report for details.',
    );
  });

  it.each([
    ['2 failed\n', '2 failed. See the report for details.'],
    ['no summary', 'Script execution failed. See the report for details.'],
  ])(
    'points a failed run at the report, not at logs that do not exist (%j)',
    async (stdout, expected) => {
      const service = Object.create(ExecutionService.prototype) as unknown as {
        executePlaywrightDirectly: (
          ...args: unknown[]
        ) => Promise<{ error: string | null }>;
      };
      Object.assign(service, {
        logger: {
          log: jest.fn(),
          debug: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        },
        containerExecutorService: {
          resolveWorkerDir: async () => '/worker',
          resolveBrowsersPath: async () => undefined,
        },
        loadPlaywrightReport: () =>
          Promise.reject(Object.assign(new Error('none'), { code: 'ENOENT' })),
        executeCommandSafely: jest
          .fn()
          .mockResolvedValue({ success: false, stdout, stderr: '' }),
      });
      const result = await service.executePlaywrightDirectly(
        { scriptContent: 'test()', fileName: 'a.spec.ts' },
        '/tmp/reports',
        false,
        undefined,
        'run-1',
      );
      expect(result.error).toBe(expected);
    },
  );
});
