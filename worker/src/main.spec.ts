const mockCreate = jest.fn();
const mockRunner = jest.fn();
jest.mock('@nestjs/core', () => ({ NestFactory: { create: mockCreate } }));
jest.mock('./app.module', () => ({ AppModule: class {} }));
jest.mock('nestjs-pino', () => ({ Logger: class {} }));
jest.mock('./private-agent/private-agent-runner', () => ({
  startPrivateAgentRunner: mockRunner,
}));
jest.mock('./common/security/secret-crypto', () => ({
  assertSecretKeyUsable: jest.fn(),
}));
jest.mock('./common/runtime-mode', () => ({
  isCloudWorkerRuntime: () => false,
}));
jest.mock('./common/sentry-reporter', () => ({ initSentry: jest.fn() }));

const env = { ...process.env };
let exit: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  exit = jest
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  process.env = { ...env };
  exit.mockRestore();
  error.mockRestore();
});

const loadMain = async () => {
  jest.isolateModules(() => {
    require('./main');
  });
  await new Promise((resolve) => setImmediate(resolve));
};

it('exits 1 without the connection string when the worker fails to start', async () => {
  delete process.env.SUPERCHECK_RUNTIME_MODE;
  mockCreate.mockRejectedValue(
    new Error(
      'connect failed redis://:s3cret@redis.internal:6379 (ECONNREFUSED)',
    ),
  );
  await loadMain();
  expect(mockCreate).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ abortOnError: false }),
  );
  expect(exit).toHaveBeenCalledWith(1);
  const logged = error.mock.calls.flat().join(' ');
  expect(logged).toContain(
    'Worker failed to start: connect failed [url] (ECONNREFUSED)',
  );
  expect(logged).not.toContain('s3cret');
});

it('exits 1 when the private agent runner fails to start', async () => {
  process.env.SUPERCHECK_RUNTIME_MODE = 'private-agent';
  mockRunner.mockRejectedValue('boom');
  await loadMain();
  expect(mockCreate).not.toHaveBeenCalled();
  expect(exit).toHaveBeenCalledWith(1);
  expect(error).toHaveBeenCalledWith('Worker failed to start: boom');
});

it('logs the error name when the message is empty', async () => {
  delete process.env.SUPERCHECK_RUNTIME_MODE;
  mockCreate.mockRejectedValue(new AggregateError([], ''));
  await loadMain();
  expect(error).toHaveBeenCalledWith('Worker failed to start: AggregateError');
});

it('warns at startup when the secret key or app URL is missing', async () => {
  delete process.env.SUPERCHECK_RUNTIME_MODE;
  process.env.SECRET_ENCRYPTION_KEY = '';
  process.env.APP_URL = 'https://app.example.com';
  const warn = jest.fn();
  mockCreate.mockResolvedValue({
    useLogger: jest.fn(),
    enableShutdownHooks: jest.fn(),
    listen: jest.fn(),
    get: () => ({ log: jest.fn(), warn }),
  });
  await loadMain();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain('SECRET_ENCRYPTION_KEY is not set');
});
