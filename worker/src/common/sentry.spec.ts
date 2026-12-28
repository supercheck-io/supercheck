jest.mock('@sentry/node', () => ({
  init: jest.fn(),
  isInitialized: jest.fn(() => false),
  httpIntegration: jest.fn(() => ({ name: 'Http' })),
  nativeNodeFetchIntegration: jest.fn(() => ({ name: 'NodeFetch' })),
  pinoIntegration: jest.fn(() => ({ name: 'Pino' })),
  consoleLoggingIntegration: jest.fn(() => ({ name: 'ConsoleLogging' })),
  captureException: jest.fn(),
  close: jest.fn().mockResolvedValue(true),
  onUnhandledRejectionIntegration: jest.fn(() => ({
    name: 'OnUnhandledRejection',
  })),
}));

import * as Sentry from '@sentry/node';
import {
  reportJobFailure,
  redactErrorMessage,
  getSentryOptions,
  initSentry,
  scrubWorkerEvent,
  scrubString,
} from './sentry';
import { scrubLog } from './sentry-scrub';

const DSN = 'https://abc@o1.ingest.sentry.io/1';

describe('enable gate', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
    jest.clearAllMocks();
  });

  it('is off without a DSN', () => {
    expect(getSentryOptions({}, false)).toBeNull();
    expect(getSentryOptions({ SENTRY_DSN: '  ' }, false)).toBeNull();
  });

  it('is off for private agents even with a DSN', () => {
    expect(
      getSentryOptions(
        { SENTRY_DSN: DSN, SUPERCHECK_RUNTIME_MODE: 'private-agent' },
        false,
      ),
    ).toBeNull();
  });

  it('is off when self-hosted even with a DSN', () => {
    expect(getSentryOptions({ SENTRY_DSN: DSN }, true)).toBeNull();
  });

  it('initSentry does not call Sentry.init when gated off', () => {
    process.env.SENTRY_DSN = DSN;
    process.env.SELF_HOSTED = 'true';
    expect(initSentry()).toBe(false);
    delete process.env.SENTRY_DSN;
    process.env.SELF_HOSTED = 'false';
    expect(initSentry()).toBe(false);
    expect(Sentry.init).not.toHaveBeenCalled();
  });

  it('inits privately on cloud with a DSN', () => {
    process.env.SENTRY_DSN = DSN;
    process.env.SELF_HOSTED = 'false';
    process.env.SENTRY_RELEASE = '1.2.3';
    expect(initSentry()).toBe(true);
    const opts = (Sentry.init as jest.Mock).mock.calls[0][0];
    expect(opts.release).toBe('1.2.3');
    expect(opts.tracesSampleRate).toBeUndefined();
    expect(opts.sendDefaultPii).toBe(false);
    expect(opts.includeLocalVariables).toBe(false);
    expect(opts.beforeBreadcrumb({ message: 'x' })).toBeNull();
    const names = opts
      .integrations([
        { name: 'Console' },
        { name: 'RequestData' },
        { name: 'LocalVariablesAsync' },
        { name: 'ProcessSession' },
        { name: 'OnUnhandledRejection' },
        { name: 'Dedupe' },
      ])
      .map((i: { name: string }) => i.name);
    expect(names).toEqual([
      'Dedupe',
      'OnUnhandledRejection',
      'Http',
      'NodeFetch',
    ]);
    expect(opts.tracesSampler).toBeUndefined(); // no rate: tracing fully off
    expect(opts.enableLogs).toBe(false);
    expect(Sentry.onUnhandledRejectionIntegration).toHaveBeenCalledWith({
      mode: 'strict',
    });
  });
});

describe('scrubString', () => {
  it.each([
    ['Bearer abc.def-123', 'abc.def'],
    ['password=hunter2', 'hunter2'],
    ['api_key: sk_live_abc', 'sk_live_abc'],
    ['mail bob@example.com now', 'bob@example.com'],
    ['postgres://u:pw@db:5432/x', 'pw@db'],
    ['GET https://a.test/p?token=abc&x=1 failed', 'token=abc'],
    ['{"password":"hunter2"}', 'hunter2'],
    ["{'token': 'tok123'}", 'tok123'],
    ['"apiKey" : "k-9999"', 'k-9999'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['Authorization: Bearer abc123xyz', 'abc123xyz'],
    ['Authorization: Digest user=bob nonce=zzz', 'zzz'],
    ['Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
    ['Cookie: a=1; sid=zzz; b=2\nnext', 'sid=zzz'],
    ['Set-Cookie: sid=abc; Path=/; HttpOnly', 'Path=/'],
    ["locator('#login-secret-box') not found", 'login-secret-box'],
    ['expected "Welcome back Alice" to be visible', 'Alice'],
    ['page.fill(`input[name=ssn]`, 1)', 'ssn'],
    ['unterminated "leaky text here', 'leaky'],
  ])('redacts %s', (input, leaked) => {
    expect(scrubString(input)).not.toContain(leaked);
  });

  it('redacts Drizzle params and shortens the SQL', () => {
    const sql = `select ${'col, '.repeat(60)} from users where email = $1`;
    const out = scrubString(`Failed query: ${sql}\nparams: bob@x.test,pw123`);
    expect(out).toContain('params: [redacted]');
    expect(out).not.toContain('bob@x.test');
    expect(out).not.toContain('pw123');
    expect(out.length).toBeLessThanOrEqual(240);
  });

  it('keeps canonical UUIDs readable but redacts other long tokens', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    expect(scrubString(`run ${uuid} failed`)).toBe(`run ${uuid} failed`);
    expect(scrubString(`id ${'a1b2'.repeat(10)} x`)).toBe('id [redacted] x');
  });

  it('caps length', () => {
    expect(scrubString('a b '.repeat(500)).length).toBeLessThanOrEqual(503);
  });

  it.each([
    'key-',
    'token-',
    'a@',
    'http://',
    'password:',
    '"',
    "'",
    'Bearer ',
    'cookie:',
    'a'.repeat(7),
    ' ',
  ])('scrubs a 100 KB adversarial input (%j) quickly', (unit) => {
    const input = unit.repeat(Math.ceil(100_000 / unit.length));
    const start = performance.now();
    scrubString(input);
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe('scrubWorkerEvent', () => {
  it('drops request, extra, breadcrumbs and unsafe context, keeps allowed fields', () => {
    const event = scrubWorkerEvent<Sentry.ErrorEvent>({
      type: undefined,
      request: { url: 'https://x.test/a?b=1', headers: { cookie: 's' } },
      extra: { script: 'secret' },
      breadcrumbs: [{ message: 'log' }],
      server_name: 'host',
      user: { id: 'u1', email: 'a@b.co', ip_address: '1.1.1.1' },
      contexts: {
        runtime: { name: 'node' },
        os: { name: 'linux' },
        app: { x: 1 },
      },
      tags: { organizationId: 'o1', testName: 'My test', runId: 'r1' },
      exception: {
        values: [
          {
            value: 'failed for a@b.co with password=abc',
            stacktrace: {
              frames: [{ filename: 'f', vars: { a: 1 }, context_line: 'x' }],
            },
          },
        ],
      },
    }) as unknown as Record<string, any>;
    expect(event.request).toBeUndefined();
    expect(event.extra).toBeUndefined();
    expect(event.breadcrumbs).toBeUndefined();
    expect(event.server_name).toBeUndefined();
    expect(event.user).toEqual({ id: 'u1' });
    expect(Object.keys(event.contexts)).toEqual(['runtime', 'os']);
    expect(event.tags).toEqual({ organizationId: 'o1', runId: 'r1' });
    expect(event.exception.values[0].value).toBe('Error');
    expect(event.exception.values[0].stacktrace.frames[0]).toEqual({
      filename: 'f',
    });
  });
});

describe('reportJobFailure', () => {
  it('sends the error name and frames, never the message', () => {
    const err = new Error(
      'Received: Welcome John Smith\n    at fake (/customer/secret.ts:1:2)',
    );
    err.name = 'UnrecoverableError';
    reportJobFailure({ id: 'j1' }, err);
    const sent = (Sentry.captureException as jest.Mock).mock.calls.at(
      -1,
    )?.[0] as Error;
    expect(sent.message).toBe('UnrecoverableError');
    expect(sent.name).toBe('UnrecoverableError');
    expect(sent.stack).toMatch(/^UnrecoverableError\n\s+at /);
    expect(sent.stack).toContain('sentry.spec.ts');
    expect(JSON.stringify([sent.message, sent.stack])).not.toMatch(
      /John Smith|customer\/secret/,
    );
  });

  it('sends only the exception type as its value', () => {
    const event = scrubWorkerEvent<Sentry.ErrorEvent>({
      type: undefined,
      exception: {
        values: [{ type: 'SyntaxError', value: 'Unexpected token "John"' }],
      },
    });
    expect(event.exception?.values?.[0].value).toBe('SyntaxError');
  });

  it('sends no frames when .message changed after .stack was read', () => {
    const err = new Error(
      'Welcome John Smith\n    at /tests/john-smith-acct.spec.ts:12:3',
    );
    void err.stack;
    err.message = 'Welcome';
    const sent = redactErrorMessage(err);
    expect(sent.stack).toBe('Error');
  });

  it('sends no frames for an empty message over a multi-line header', () => {
    const err = new Error('');
    err.stack =
      'Error: Welcome John\n    at /tests/john-smith-acct.spec.ts:12:3';
    expect(redactErrorMessage(err).stack).toBe('Error');
  });

  it('drops all frames when the stack does not contain the message', () => {
    const err = new Error('Welcome John Smith');
    err.stack = 'Error: rewritten\n    at leak (/customer/secret.ts:1:2)';
    expect(redactErrorMessage(err).stack).toBe('Error');
  });

  it('tags IDs only and never forwards job.data', () => {
    const err = new Error('boom');
    reportJobFailure(
      {
        id: 'j1',
        queueName: 'k6',
        data: {
          runId: 'r1',
          organizationId: 'o1',
          projectId: 'p1',
          script: 'SECRET',
          testName: 'n',
        },
      },
      err,
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: {
        jobId: 'j1',
        queue: 'k6',
        runId: 'r1',
        organizationId: 'o1',
        projectId: 'p1',
      },
    });
  });
});

describe('runJobInSpan', () => {
  it('runs the job, rethrows the same error and never fails on metrics', async () => {
    const S = Sentry as unknown as Record<string, unknown>;
    S.continueTrace = jest.fn((_t, fn: () => unknown) => fn());
    S.startSpan = jest.fn((_o, fn: () => unknown) => fn());
    S.metrics = {
      distribution: jest.fn(() => {
        throw new Error('metrics down');
      }),
    };
    const { runJobInSpan } = await import('./sentry');
    const job = {
      id: '1',
      queueName: 'k6-global',
      timestamp: Date.now(),
      data: { _trace: { sentryTrace: 't-s-1' } },
    };
    await expect(runJobInSpan(job, 'k6', async () => 7)).resolves.toBe(7);
    const err = Object.assign(new Error('later'), { name: 'DelayedError' });
    await expect(
      runJobInSpan(job, 'k6', async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(S.continueTrace).toHaveBeenCalledWith(
      { sentryTrace: 't-s-1', baggage: undefined },
      expect.any(Function),
    );
  });
});

describe('scrubLog', () => {
  const log = (message: string) =>
    ({ level: 'error', message, attributes: {} }) as Parameters<
      typeof scrubLog
    >[0];

  it.each([
    '[t1] Playwright stdout:\n--- STDOUT START ---\nsecret page text\n--- STDOUT END ---\n',
    '[t1] Playwright stderr:\n--- STDERR START ---\nboom\n--- STDERR END ---\n',
    '[r1] k6 stderr output:\nERRO customer script line',
    '[run-output] [t1] Playwright execution failed: Received: Welcome John Smith',
    '[run-output] [m1] Synthetic test failed: Checkout - expected 200',
    '[run-output] [t1] Single test execution error: Unexpected token \'W\', "Welcome John" is not valid JSON',
    '[run-output] [Playwright Test] t1 crashed: Failed to prepare test: const user = "jane"',
    '[run-output] [r1] Job execution error: Received: Welcome John Smith',
    '[run-output] [Playwright Job] r1 crashed: Received: Welcome John Smith',
    '[run-output] [r1] k6 container execution error: ERRO customer script line',
    '[run-output] [Event:failed] Job j1 failed with error: Received: Welcome John Smith',
    '[run-output] [m1] Synthetic test execution failed: Received: Welcome John Smith',
    '[run-output] [t1] Test execution job ID: j1 failed. Error: Received: Welcome John Smith',
  ])('drops customer run output: %s', (message) => {
    expect(scrubLog(log(message))).toBeNull();
  });

  it.each([
    '[Container] Container execution failed: exit 1',
    '[t1] Unhandled error during single test execution (SyntaxError)',
    '[r1] Unhandled error during job execution (Error)',
    '[r1] k6 container execution error (Error)',
    '[Event:failed] Job j1 failed (UnrecoverableError)',
    '[m1] Synthetic test execution failed (UnrecoverableError)',
  ])('keeps other error logs: %s', (message) => {
    expect(scrubLog(log(message))?.message).toBe(message);
  });
});

describe('worker tracing options', () => {
  it('samples at the env rate, never health or metrics, and never propagates', () => {
    const opts = getSentryOptions(
      { SENTRY_DSN: DSN, SENTRY_TRACES_SAMPLE_RATE: '0.5' },
      false,
    )!;
    const sampler = opts.tracesSampler!;
    const ctx = (name: string) =>
      ({
        name,
        inheritOrSampleWith: (rate: number) => rate,
      }) as unknown as Parameters<typeof sampler>[0];
    expect(sampler(ctx('POST /jobs'))).toBe(0.5);
    expect(sampler(ctx('GET /health/ready'))).toBe(0);
    expect(sampler(ctx('GET /queue-alerting/metrics'))).toBe(0);
    const redis = { ...ctx('hget'), attributes: { 'db.system.name': 'redis' } };
    expect(sampler(redis)).toBe(0);
    expect(sampler({ ...redis, attributes: { 'db.system': 'redis' } })).toBe(0);
    expect(sampler({ ...redis, parentSampled: true })).toBe(0.5);
    expect(opts.tracePropagationTargets).toEqual([]);
    (opts.integrations as (d: { name: string }[]) => unknown)([]);
    // Outgoing requests (customer targets) never become spans.
    const httpOpts = (Sentry.httpIntegration as jest.Mock).mock.calls.at(-1)[0];
    expect(httpOpts.breadcrumbs).toBe(false);
    expect(httpOpts.ignoreOutgoingRequests()).toBe(true);
  });
});
