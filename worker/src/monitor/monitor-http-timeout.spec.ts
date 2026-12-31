/**
 * A slow target against the real axios, pinning and resource manager code: which time limit ends the check
 * decides what the customer reads in the alert.
 */
import { createServer, type AddressInfo, type Server } from 'node:net';
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import { StandardizedErrorHandler } from '../common/errors/standardized-error-handler';
import { ResourceManagerService } from '../common/resources/resource-manager.service';
import { CredentialSecurityService } from '../common/security/credential-security.service';
import { EnhancedValidationService } from '../common/validation/enhanced-validation.service';
import { MonitorService } from './monitor.service';

jest.mock('../execution/services/execution.service', () => ({}));
// Reading the project secret takes one database round trip.
jest.mock('./monitor-secret', () => ({
  ...jest.requireActual<object>('./monitor-secret'),
  resolveMonitorSecret: () =>
    new Promise((resolve) =>
      setTimeout(() => resolve({ ok: true, value: 'token-value' }), 5),
    ),
}));

describe('an HTTP check of a target that does not answer in time', () => {
  const previousAllowInternal = process.env.ALLOW_INTERNAL_TARGETS;
  const resourceManager = new ResourceManagerService();
  // Jest's own heap is above the worker's limit; only the time limit matters here.
  resourceManager['limits'].maxMemoryUsageMB = 100_000;
  let server: Server;

  beforeAll(async () => {
    process.env.ALLOW_INTERNAL_TARGETS = 'true';
    // Accepts the connection and never answers.
    server = createServer((socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
  });
  afterAll(() => {
    if (previousAllowInternal === undefined)
      delete process.env.ALLOW_INTERNAL_TARGETS;
    else process.env.ALLOW_INTERNAL_TARGETS = previousAllowInternal;
    server.close();
    resourceManager.shutdown();
  });

  it.each([
    ['without a login', undefined],
    ['with a token from a project secret', { type: 'bearer', secretKey: 'K' }],
  ])('is stored as a timeout that names the limit, %s', async (_name, auth) => {
    const service = Object.assign(Object.create(MonitorService.prototype), {
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      httpService: new HttpService(axios.create()),
      enhancedValidationService: new EnhancedValidationService(),
      credentialSecurityService: new CredentialSecurityService(),
      errorHandler: new StandardizedErrorHandler(),
      resourceManager,
      dbService: {},
    }) as MonitorService;
    const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
    const result = await service['executeHttpRequest'](url, {
      timeoutSeconds: 1,
      auth,
    } as never);
    expect(result).toMatchObject({
      status: 'timeout',
      isUp: false,
      details: { errorMessage: 'Request timed out after 1 second' },
    });
  });
});
