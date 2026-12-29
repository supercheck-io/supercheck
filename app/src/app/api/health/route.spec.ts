/**
 * @jest-environment node
 */
const mockSend = jest.fn();
const mockDestroy = jest.fn();

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockSend, destroy: mockDestroy })),
  HeadBucketCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
const mockExecute = jest.fn();
jest.mock('@/utils/db', () => ({ db: { execute: (...args: unknown[]) => mockExecute(...args) } }));
jest.mock('drizzle-orm', () => ({ sql: jest.fn() }));
const mockBehind = jest.fn();
jest.mock('@/lib/on-call/health', () => ({ onCallIsBehind: () => mockBehind() }));
const mockReport = jest.fn();
jest.mock('@/lib/sentry-lazy', () => ({ reportProblem: (...args: unknown[]) => mockReport(...args) }));
const mockPing = jest.fn();
jest.mock('@/lib/queue', () => ({ getRedisConnection: async () => ({ ping: mockPing }) }));


const { S3Client: S3ClientMock, HeadBucketCommand: HeadBucketMock } = jest.requireMock('@aws-sdk/client-s3');

const unsetEnv = (key: string) => {
  delete (process.env as Record<string, string | undefined>)[key];
};

// The route caches the S3 result at module level, so load a fresh copy per call.
const loadGet = async () => {
  let GET!: () => Promise<Response>;
  await jest.isolateModulesAsync(async () => {
    ({ GET } = await import('./route'));
  });
  return GET;
};
const call = async () => (await (await loadGet())()).json();

describe('GET /api/health S3 check', () => {
  const env = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    mockExecute.mockResolvedValue([]);
    mockBehind.mockResolvedValue(false);
    process.env = { ...env, S3_ENDPOINT: 'http://s3:9000' };
    unsetEnv('REDIS_HOST');
  });

  afterAll(() => {
    process.env = env;
  });

  it('is ok when HeadBucket succeeds', async () => {
    mockSend.mockResolvedValue({});
    const body = await call();
    expect(body.checks.s3.status).toBe('ok');
    expect(body.status).toBe('ok');
    expect(mockDestroy).toHaveBeenCalled();
  });

  it('is ok when the bucket does not exist yet but the backend answers', async () => {
    mockSend.mockRejectedValue({ name: 'NotFound', $metadata: { httpStatusCode: 404, requestId: 'abc' } });
    const body = await call();
    expect(body.checks.s3.status).toBe('ok');
    expect(mockDestroy).toHaveBeenCalled();
  });

  it('accepts NoSuchBucket', async () => {
    mockSend.mockRejectedValue({ name: 'NoSuchBucket', $metadata: { requestId: 'abc' } });
    expect((await call()).checks.s3.status).toBe('ok');
  });

  it('does not treat a bodiless 404 without an S3 request id as healthy', async () => {
    mockSend.mockRejectedValue({ name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    const body = await call();
    expect(body.checks.s3.status).toBe('error');
  });

  it('never returns database driver errors to anonymous callers', async () => {
    mockSend.mockResolvedValue({});
    mockExecute.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const body = await call();
    expect(body.checks.database.error).toBe('Database connection failed');
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });

  it('degrades on 501 and reports name and status only', async () => {
    mockSend.mockRejectedValue({ name: 'NotImplemented', message: 'secret-host:9000', $metadata: { httpStatusCode: 501 } });
    const body = await call();
    expect(body.status).toBe('degraded');
    expect(body.checks.s3.error).toBe('S3 probe failed: NotImplemented (501)');
    expect(body.checks.s3.error).not.toContain('secret-host');
    expect(mockDestroy).toHaveBeenCalled();
  });

  it('degrades on timeout and a thrown non-object', async () => {
    mockSend.mockRejectedValueOnce({ name: 'TimeoutError' });
    expect((await call()).checks.s3.error).toBe('S3 probe failed: TimeoutError');
    mockSend.mockRejectedValueOnce(null);
    expect((await call()).checks.s3.status).toBe('error');
  });

  it('configures the client and bucket from env, with a timeout signal', async () => {
    process.env.S3_TEST_BUCKET_NAME = 'custom-bucket';
    process.env.AWS_ACCESS_KEY_ID = 'ak';
    process.env.AWS_SECRET_ACCESS_KEY = 'sk';
    mockSend.mockResolvedValue({});
    await (await loadGet())();
    expect(S3ClientMock).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: 'http://s3:9000',
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
    }));
    expect(HeadBucketMock).toHaveBeenCalledWith({ Bucket: 'custom-bucket' });
    expect(mockSend.mock.calls[0][1]).toEqual({ abortSignal: expect.any(AbortSignal) });
  });

  it('degrades when credentials are rejected', async () => {
    mockSend.mockRejectedValue({ name: 'Forbidden', $metadata: { httpStatusCode: 403 } });
    const body = await call();
    expect(body.checks.s3.status).toBe('error');
    expect(body.status).toBe('degraded');
  });

  it('degrades when the endpoint is unreachable', async () => {
    mockSend.mockRejectedValue(new Error('getaddrinfo ENOTFOUND s3'));
    const body = await call();
    expect(body.checks.s3.status).toBe('error');
    expect(body.status).toBe('degraded');
  });

  it('skips the check when S3_ENDPOINT is unset', async () => {
    unsetEnv('S3_ENDPOINT');
    const body = await call();
    expect(body.checks.s3).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('shares one probe across concurrent requests and caches the result', async () => {
    mockSend.mockResolvedValue({});
    const get = await loadGet();
    await Promise.all([get(), get(), get()]);
    await get();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('reports a fixed message, and caches it, when the client cannot be built', async () => {
    (S3ClientMock as jest.Mock).mockImplementationOnce(() => {
      throw new Error('bad endpoint http://secret-host');
    });
    const get = await loadGet();
    const body = await (await get()).json();
    expect(body.checks.s3.error).toBe('S3 connection failed');
    await get();
    expect(S3ClientMock).toHaveBeenCalledTimes(1);
  });

  it('omits latencyMs on cache hits', async () => {
    mockSend.mockResolvedValue({});
    const get = await loadGet();
    expect((await (await get()).json()).checks.s3.latencyMs).toEqual(expect.any(Number));
    expect((await (await get()).json()).checks.s3.latencyMs).toBeUndefined();
  });

  it('degrades on a 403 even when it carries an S3 request id', async () => {
    mockSend.mockRejectedValue({ name: 'Forbidden', $metadata: { httpStatusCode: 403, requestId: 'abc' } });
    const body = await call();
    expect(body.checks.s3.error).toBe('S3 probe failed: Forbidden (403)');
    expect(body.status).toBe('degraded');
  });

  it('re-probes when the bucket or credentials change within the TTL', async () => {
    mockSend.mockResolvedValue({});
    const get = await loadGet();
    await get();
    process.env.S3_TEST_BUCKET_NAME = 'other-bucket';
    await get();
    process.env.AWS_ACCESS_KEY_ID = 'other-key';
    await get();
    process.env.AWS_SECRET_ACCESS_KEY = 'rotated-secret';
    await get();
    process.env.AWS_REGION = 'eu-west-1';
    await get();
    expect(mockSend).toHaveBeenCalledTimes(5);
  });
});

describe('GET /api/health Redis check', () => {
  const env = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    mockExecute.mockResolvedValue([]);
    process.env = { ...env, REDIS_HOST: 'redis' };
    unsetEnv('S3_ENDPOINT');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    process.env = env;
  });

  it('is ok when ping answers', async () => {
    mockPing.mockResolvedValue('PONG');
    const body = await call();
    expect(body.status).toBe('ok');
    expect(body.checks.redis.status).toBe('ok');
  });

  it('degrades after 5 s when ping never answers', async () => {
    jest.useFakeTimers();
    mockPing.mockReturnValue(new Promise(() => undefined));
    const get = await loadGet();
    const pending = get();
    await jest.advanceTimersByTimeAsync(4999);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const body = await (await pending).json();
    expect(body.status).toBe('degraded');
    expect(body.checks.redis).toEqual({ status: 'error', error: 'Redis connection failed' });
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('GET /api/health on-call check', () => {
  const env = process.env;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...env };
    unsetEnv('REDIS_HOST');
    unsetEnv('S3_ENDPOINT');
    mockExecute.mockResolvedValue([]);
  });
  afterAll(() => {
    process.env = env;
  });

  it('is ok when nothing is overdue, and asks the database once for several requests', async () => {
    mockBehind.mockResolvedValue(false);
    const get = await loadGet();
    expect(await (await get()).json()).toMatchObject({ status: 'ok', checks: { onCall: { status: 'ok' } } });
    await get();
    expect(mockBehind).toHaveBeenCalledTimes(1);
  });

  it('degrades but keeps serving when pages are overdue or the check fails', async () => {
    mockBehind.mockResolvedValueOnce(true);
    const response = await (await loadGet())();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'degraded', checks: { onCall: { error: 'On-call paging is behind' } } });
    jest.spyOn(console, 'error').mockImplementationOnce(() => {});
    mockBehind.mockRejectedValueOnce(new Error('relation missing at 10.0.0.5'));
    const body = await call();
    expect(body).toMatchObject({ status: 'degraded', checks: { onCall: { error: 'On-call check failed' } } });
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });

  it('tells us once per outage', async () => {
    const now = jest.spyOn(Date, 'now');
    const get = await loadGet();
    for (const [minute, behind] of [true, true, false, true].entries()) {
      now.mockReturnValue(1_800_000_000_000 + minute * 60_000);
      mockBehind.mockResolvedValueOnce(behind);
      await get();
    }
    now.mockRestore();
    expect(mockReport.mock.calls.map(([message]) => message)).toEqual(['On-call paging is behind', 'On-call paging is behind']);
  });

  it('ignores a slow answer that a newer check has replaced', async () => {
    const now = jest.spyOn(Date, 'now');
    const get = await loadGet();
    let answer!: (behind: boolean) => void;
    now.mockReturnValue(1_800_000_000_000);
    mockBehind.mockReturnValueOnce(new Promise<boolean>((resolve) => { answer = resolve; }));
    const slow = get();
    await new Promise((resolve) => setImmediate(resolve));
    now.mockReturnValue(1_800_000_020_000);
    mockBehind.mockResolvedValueOnce(true);
    await get();
    answer(false);
    await slow;
    now.mockReturnValue(1_800_000_040_000);
    mockBehind.mockResolvedValueOnce(true);
    await get();
    now.mockRestore();
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it('is left out when the database is down', async () => {
    jest.spyOn(console, 'error').mockImplementationOnce(() => {});
    mockExecute.mockRejectedValueOnce(new Error('down'));
    const body = await call();
    expect(body.status).toBe('unhealthy');
    expect(body.checks.onCall).toBeUndefined();
  });
});
