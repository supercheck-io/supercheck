/**
 * Monitor checks against a real HTTP server on 127.0.0.1, with the real axios and the real redirect and
 * pinning code: what reaches the server, and how its answer is judged.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import { StandardizedErrorHandler } from '../common/errors/standardized-error-handler';
import { CredentialSecurityService } from '../common/security/credential-security.service';
import { EnhancedValidationService } from '../common/validation/enhanced-validation.service';
import { MonitorService } from './monitor.service';

jest.mock('../execution/services/execution.service', () => ({}));

const service: MonitorService = Object.assign(
  Object.create(MonitorService.prototype),
  {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    httpService: new HttpService(axios.create()),
    enhancedValidationService: new EnhancedValidationService(),
    credentialSecurityService: new CredentialSecurityService(),
    errorHandler: new StandardizedErrorHandler(),
    resourceManager: {
      executeWithResourceLimits: (_id: string, run: () => Promise<unknown>) =>
        run(),
      getConnectionPool: () => ({ id: 'pool' }),
      acquireConnection: () => ({ trackRequest: jest.fn() }),
      getResourceStats: () => ({ limits: { maxResponseSizeMB: 1 } }),
      releaseConnection: jest.fn(),
    },
  },
);

const previousAllowInternal = process.env.ALLOW_INTERNAL_TARGETS;
let server: Server;
let base = '';
let seen: { url?: string; body: string; headers: IncomingHttpHeaders }[] = [];

const redirects: Record<string, string> = {
  '/moved': '/ok',
  '/moved-to-missing': '/missing',
  '/moved-to-metadata': 'http://169.254.169.254/latest/meta-data',
  '/loop': '/loop',
  // The bytes a server sends when it does not encode the address: UTF-8, and Latin-1.
  '/moved-utf8': Buffer.from('/straße').toString('latin1'),
  '/moved-latin1': '/straße',
  '/login': '/signin?next=%2F&token=s3cret#state=s3cret',
  '/login-absolute': 'https://id.example.com/signin?code=s3cret',
};
const pages: Record<string, [contentType: string, body: Buffer]> = {
  '/latin1': [
    'text/html; charset=iso-8859-1',
    Buffer.from('Verfügbar', 'latin1'),
  ],
  '/quoted': ['text/html; Charset="ISO-8859-1"', Buffer.from('é', 'latin1')],
  '/utf8': ['text/html', Buffer.from('Verfügbar')],
  '/other-parameter': [
    'text/html; x-charset=iso-8859-1',
    Buffer.from('Verfügbar'),
  ],
  '/unknown-charset': ['text/html; charset=nope', Buffer.from('Verfügbar')],
  '/meta': [
    'text/html',
    Buffer.from('<meta charset="iso-8859-1">Verfügbar', 'latin1'),
  ],
  '/meta-http-equiv': [
    'text/html',
    Buffer.from(
      "<META http-equiv='Content-Type' content='text/html; charset=windows-1252'>Verfügbar",
      'latin1',
    ),
  ],
  '/utf8-bom-over-meta': [
    'text/html',
    Buffer.from('\ufeff<meta charset="windows-1252">Verfügbar'),
  ],
  '/meta-utf16': ['text/html', Buffer.from('<meta charset=utf-16>Verfügbar')],
  '/utf16le': ['text/html', Buffer.from('\ufeffVerfügbar', 'utf16le')],
  '/utf16be-over-header': [
    'text/html; charset=utf-8',
    Buffer.from('\ufeffVerfügbar', 'utf16le').swap16(),
  ],
  '/meta-after-header': [
    'text/html; charset=utf-8',
    Buffer.from('<meta charset="iso-8859-1">Verfügbar'),
  ],
  '/meta-in-json': [
    'application/json',
    Buffer.from('{"page": "<meta charset=iso-8859-1>Verfügbar"}'),
  ],
  '/json': ['application/json', Buffer.from('{"status": "ok"}')],
  '/huge': ['text/html; charset=iso-8859-1', Buffer.alloc(3_000_000, 'x')],
};

beforeAll(async () => {
  process.env.ALLOW_INTERNAL_TARGETS = 'true';
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      seen.push({
        url,
        body: Buffer.concat(chunks).toString(),
        headers: req.headers,
      });
      if (redirects[url]) {
        res.writeHead(301, { location: redirects[url] }).end();
      } else if (url === '/login-page') {
        res
          .writeHead(302, {
            location: '/signin?code=s3cret',
            refresh: '0;url=/signin?code=s3cret',
          })
          .end('<a href="/signin?code=s3cret">Moved</a>');
      } else if (url === '/no-location') {
        res.writeHead(301).end();
      } else if (url === '/temporary') {
        res.writeHead(307, { location: '/ok' }).end();
      } else if (url === '/missing') {
        res.writeHead(404).end();
      } else if (url === '/drip') {
        const timer = setInterval(() => res.write('x'), 100);
        res.on('close', () => clearInterval(timer));
      } else if (pages[url]) {
        res
          .writeHead(200, { 'content-type': pages[url][0] })
          .end(pages[url][1]);
      } else {
        res.end('healthy 123');
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (previousAllowInternal === undefined)
    delete process.env.ALLOW_INTERNAL_TARGETS;
  else process.env.ALLOW_INTERNAL_TARGETS = previousAllowInternal;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seen = [];
});

const check = (path: string, config: Record<string, unknown> = {}) =>
  service['executeHttpRequest'](base + path, config);

describe('expected redirect status', () => {
  it.each([
    ['/moved', '301'],
    ['/moved', '3xx'],
    ['/moved', '300-399'],
    ['/moved', '301,404'],
    ['/no-location', '300-399'],
    ['/loop', '3xx'],
    ['/moved-to-metadata', '301'],
  ])('%s is up for %s without calling the destination', async (path, codes) => {
    const result = await check(path, { expectedStatusCodes: codes });
    expect(result).toMatchObject({
      status: 'up',
      isUp: true,
      details: { statusCode: 301 },
    });
    expect(seen.map(({ url }) => url)).toEqual([path]);
  });

  it.each([
    ['/moved', {}, 'up', 200],
    ['/moved', { expectedStatusCodes: '200-399' }, 'up', 200],
    ['/moved-to-missing', { expectedStatusCodes: '200-399' }, 'down', 404],
  ])(
    '%s with %j still checks the destination',
    async (path, config, status, code) => {
      const result = await check(path, config);
      expect(result).toMatchObject({ status, details: { statusCode: code } });
      expect(seen).toHaveLength(2);
    },
  );

  // A login that redirects elsewhere than expected must not pass or fail on what the other page answers.
  it.each(['302', '302,404', '300,302-399'])(
    'judges another redirect than %s by its own code',
    async (codes) => {
      const result = await check('/moved-to-missing', {
        expectedStatusCodes: codes,
      });
      expect(result).toMatchObject({
        status: 'down',
        details: { statusCode: 301 },
      });
      expect(seen).toHaveLength(1);
    },
  );

  it('never stores the page of a redirect, which repeats its address', async () => {
    const plain = await check('/login-page', { expectedStatusCodes: '3xx' });
    expect(plain.isUp).toBe(true);
    const missing = await check('/login-page', {
      expectedStatusCodes: '3xx',
      keywordInBody: 'absent',
    });
    expect(missing.isUp).toBe(false);
    expect(missing.details.errorMessage).toContain('absent');
    const found = await check('/login-page', {
      expectedStatusCodes: '3xx',
      keywordInBody: 'Moved',
      keywordInBodyShouldBePresent: false,
    });
    expect(found.isUp).toBe(false);
    expect(JSON.stringify([plain, missing, found])).not.toContain('s3cret');
  });

  it.each([
    ['/login', '/signin?[REDACTED]'],
    ['/login-absolute', 'https://id.example.com/signin?[REDACTED]'],
    ['/moved', '/ok'],
  ])('stores the destination of %s without its query', async (path, stored) => {
    const result = await check(path, { expectedStatusCodes: '3xx' });
    expect(result.details.responseHeaders).toMatchObject({ location: stored });
  });

  it.each(['/moved-utf8', '/moved-latin1'])(
    'follows an address the server did not encode: %s',
    async (path) => {
      expect((await check(path)).status).toBe('up');
      expect(seen.map((request) => request.url)).toEqual([
        path,
        '/stra%C3%9Fe',
      ]);
    },
  );

  it('still refuses to follow a redirect to a metadata address', async () => {
    const result = await check('/moved-to-metadata', {
      expectedStatusCodes: '200-399',
    });
    expect(result.isUp).toBe(false);
    expect(result.details.errorMessage).toContain(
      'private or reserved networks',
    );
  });
});

describe('request body', () => {
  it.each([
    ['{"id":9007199254740993}', undefined, 'application/json'],
    ['{ "amount": 1.0 }\n', undefined, 'application/json'],
    ['"123"', undefined, 'application/json'],
    ['null', undefined, 'application/json'],
    ['plain text', undefined, 'text/plain'],
    ['{"a":1,}', 'application/json', 'application/json'],
    ['{"q":"x"}\n{"q":"y"}\n', 'application/json', 'application/json'],
    ['{ "a": 1 }', 'application/vnd.api+json', 'application/vnd.api+json'],
    [
      'a=1&b=2',
      'application/x-www-form-urlencoded',
      'application/x-www-form-urlencoded',
    ],
  ])('sends %j (Content-Type %s) as typed', async (body, type, sentType) => {
    await check('/ok', {
      method: 'POST',
      body,
      ...(type && { headers: { 'content-type': type } }),
    });
    expect(seen[0].body).toBe(body);
    expect(seen[0].headers['content-type']).toBe(sentType);
    expect(seen[0].headers['content-length']).toBe(
      String(Buffer.byteLength(body)),
    );
  });

  it('resends the same text when a 307 redirect is followed', async () => {
    const body = '{ "id": 9007199254740993 }';
    await check('/temporary', { method: 'POST', body });
    expect(seen.map((request) => request.body)).toEqual([body, body]);
  });

  it('still serialises a stored body that is an object', async () => {
    await check('/ok', { method: 'POST', body: { a: 1 } });
    expect(seen[0].body).toBe('{"a":1}');
  });
});

describe('response body charset', () => {
  it.each([
    ['/latin1', 'verfügbar', 9],
    ['/quoted', 'é', 1],
    ['/utf8', 'Verfügbar', 10],
    ['/unknown-charset', 'Verfügbar', 10],
    ['/other-parameter', 'Verfügbar', 10],
    ['/json', '"status": "ok"', 16],
    ['/meta', 'Verfügbar', 36],
    ['/meta-http-equiv', 'Verfügbar', 83],
    ['/meta-utf16', 'Verfügbar', 31],
    ['/utf8-bom-over-meta', 'Verfügbar', 42],
    ['/utf16le', 'Verfügbar', 20],
    ['/utf16be-over-header', 'Verfügbar', 20],
    ['/meta-after-header', 'Verfügbar', 37],
    ['/meta-in-json', 'Verfügbar', 47],
  ])('%s matches the keyword %s', async (path, keywordInBody, size) => {
    const result = await check(path, { keywordInBody });
    expect(result.status).toBe('up');
    expect(result.details.responseSize).toBe(size);
  });

  it('keeps the size limit and the time limit', async () => {
    const huge = await check('/huge', { keywordInBody: 'y' });
    expect(huge).toMatchObject({
      status: 'error',
      details: { responseTooLarge: true },
    });
    const slow = await check('/drip', { timeoutSeconds: 1 });
    expect(slow.status).toBe('timeout');
  });
});

describe('basic auth', () => {
  it('sends the username with an empty password', async () => {
    await check('/ok', {
      auth: { type: 'basic', username: 'sk_key', password: '' },
    });
    expect(seen[0].headers.authorization).toBe(
      `Basic ${Buffer.from('sk_key:').toString('base64')}`,
    );
  });

  it('sends nothing when no password is stored', async () => {
    await check('/ok', { auth: { type: 'basic', username: 'sk_key' } });
    expect(seen[0].headers.authorization).toBeUndefined();
  });
});

describe('settings stored with the wrong type', () => {
  it.each([
    [{ keywordInBody: 'nope', keywordInBodyShouldBePresent: 'true' }, 'down'],
    [{ keywordInBody: 'nope', keywordInBodyShouldBePresent: null }, 'down'],
    [{ keywordInBody: 'nope', keywordInBodyShouldBePresent: 'false' }, 'up'],
    [
      { keywordInBody: 'healthy', keywordInBodyShouldBePresent: 'false' },
      'down',
    ],
    [{ keywordInBody: 123 }, 'up'],
    [{ keywordInBody: 456 }, 'down'],
    [{ keywordInBody: 0 }, 'down'],
    [{ keywordInBody: '' }, 'up'],
    [{ headers: null }, 'up'],
  ])('%j is still evaluated: %s', async (config, status) => {
    expect((await check('/ok', config)).status).toBe(status);
  });

  it('reads expectClosed "true" as closed, so an open port is down', async () => {
    const open = createTcpServer();
    await new Promise<void>((resolve) =>
      open.listen(0, '127.0.0.1', () => resolve()),
    );
    try {
      const result = await service['executePortCheck']('127.0.0.1', {
        port: (open.address() as AddressInfo).port,
        protocol: 'tcp',
        expectClosed: 'true',
        timeoutSeconds: 2,
      } as never);
      expect(result.status).toBe('down');
    } finally {
      await new Promise((resolve) => open.close(resolve));
    }
  });

  it.each([
    ['daily', 25, true],
    ['daily', 23, false],
    [48, 25, false],
  ])(
    'with sslCheckFrequencyHours %j a certificate read %i hours ago is due: %s',
    async (sslCheckFrequencyHours, hours, due) => {
      const config = {
        sslCheckFrequencyHours,
        sslLastCheckedAt: new Date(
          Date.now() - hours * 3_600_000,
        ).toISOString(),
        sslCertificate: { valid: true, daysRemaining: 90 },
      };
      Object.assign(service, {
        dbService: {
          db: {
            query: {
              monitors: { findFirst: () => Promise.resolve({ config }) },
            },
          },
        },
      });
      await expect(
        service['shouldPerformSslCheck']('monitor', config),
      ).resolves.toBe(due);
    },
  );
});
