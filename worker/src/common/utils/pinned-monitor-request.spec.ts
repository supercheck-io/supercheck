import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import {
  AxiosHeaders,
  type AxiosRequestConfig,
  type AxiosResponse,
} from 'axios';
import axios from 'axios';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

import {
  requestPinnedMonitorTarget,
  resolvePublicAddress,
  vettedLookup,
} from './pinned-monitor-request';
import { MonitorRedirectError } from './network-error';

const mockLookup = lookup as jest.MockedFunction<typeof lookup>;

function response(
  status = 200,
  headers: Record<string, string> = {},
): AxiosResponse {
  return {
    status,
    statusText: String(status),
    headers,
    config: { headers: new AxiosHeaders() },
    data: 'ok',
  };
}

describe('pinned HTTP monitor requests', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['http://[::ffff:ac12:5]/', 'http://[::ffff:172.18.0.5]/'])(
    'rejects private IPv4-mapped IPv6 literal %s',
    async (url) => {
      const execute = jest.fn();
      await expect(
        requestPinnedMonitorTarget(
          { url },
          { allowInternalTargets: false, maxRedirects: 5 },
          execute,
        ),
      ).rejects.toThrow('private or reserved');
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('rejects a hostname when any DNS answer is private', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '203.0.114.10', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    const execute = jest.fn();

    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow('private or reserved');
    expect(execute).not.toHaveBeenCalled();
  });

  it('pins a public request and disables automatic redirects and proxies', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest.fn(async (config: AxiosRequestConfig) => {
      expect(config.maxRedirects).toBe(0);
      expect(config.proxy).toBe(false);
      expect(config.httpAgent).toBeDefined();
      expect(config.httpsAgent).toBeDefined();

      const pinnedLookup = (
        config.httpAgent as {
          options: { lookup: unknown };
        }
      ).options.lookup as (
        hostname: string,
        options: unknown,
        callback: (
          error: NodeJS.ErrnoException | null,
          address: string,
          family: number,
        ) => void,
      ) => void;
      const callback = jest.fn();
      pinnedLookup('monitor.example', { all: true }, callback);
      expect(callback).toHaveBeenCalledWith(null, [
        { address: '203.0.114.10', family: 4 },
      ]);

      const singleAddressCallback = jest.fn();
      pinnedLookup('monitor.example', { all: false }, singleAddressCallback);
      expect(singleAddressCallback).toHaveBeenCalledWith(
        null,
        '203.0.114.10',
        4,
      );

      return response();
    });

    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).resolves.toMatchObject({ status: 200 });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('connects through the pinned agent using Node multi-address lookup', async () => {
    const server = createServer((_request, serverResponse) => {
      serverResponse.end('ok');
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Test server did not expose a TCP address');
      }

      (mockLookup as jest.Mock).mockResolvedValueOnce([
        { address: '127.0.0.1', family: 4 },
      ]);

      const result = await requestPinnedMonitorTarget(
        { url: `http://monitor.test:${address.port}` },
        { allowInternalTargets: true, maxRedirects: 0 },
        (config) => axios.request(config),
      );

      expect(result.status).toBe(200);
      expect(result.data).toBe('ok');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('revalidates redirect destinations before connecting', async () => {
    (mockLookup as jest.Mock)
      .mockResolvedValueOnce([{ address: '203.0.114.10', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(
        response(302, { location: 'http://internal.example/admin' }),
      );

    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow('private or reserved');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('preserves redirect behavior without forwarding credentials across origins', async () => {
    (mockLookup as jest.Mock)
      .mockResolvedValueOnce([{ address: '203.0.114.10', family: 4 }])
      .mockResolvedValueOnce([{ address: '203.0.114.11', family: 4 }]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(
        response(302, { location: 'https://other.example/result' }),
      )
      .mockResolvedValueOnce(response());

    await requestPinnedMonitorTarget(
      {
        url: 'https://monitor.example/start',
        method: 'POST',
        data: 'secret body',
        auth: { username: 'monitor', password: 'secret' },
        headers: {
          Authorization: 'Bearer secret',
          'Content-Type': 'text/plain',
        },
      },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );

    const redirected = execute.mock.calls[1][0] as AxiosRequestConfig;
    expect(redirected.url).toBe('https://other.example/result');
    expect(redirected.method).toBe('GET');
    expect(redirected.data).toBeUndefined();
    expect(redirected.auth).toBeUndefined();
    expect(
      AxiosHeaders.from(redirected.headers as AxiosHeaders | undefined).get(
        'authorization',
      ),
    ).toBeUndefined();
  });

  it('drops user-configured headers on cross-origin redirects but keeps safe ones', async () => {
    (mockLookup as jest.Mock)
      .mockResolvedValueOnce([{ address: '203.0.114.10', family: 4 }])
      .mockResolvedValueOnce([{ address: '203.0.114.11', family: 4 }]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(
        response(302, { location: 'https://other.example/' }),
      )
      .mockResolvedValueOnce(response());

    await requestPinnedMonitorTarget(
      {
        url: 'https://monitor.example/start',
        headers: {
          'X-Api-Key': 'secret',
          'User-Agent': 'Supercheck-Monitor/1.0',
          Accept: 'text/plain',
        },
      },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );

    const headers = AxiosHeaders.from(
      execute.mock.calls[1][0].headers as AxiosHeaders,
    );
    expect(headers.get('x-api-key')).toBeUndefined();
    expect(headers.get('user-agent')).toBe('Supercheck-Monitor/1.0');
    expect(headers.get('accept')).toBe('text/plain');
  });

  it('treats an http to https upgrade on default ports as same-origin', async () => {
    (mockLookup as jest.Mock).mockResolvedValue([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(
        response(301, { location: 'https://monitor.example/' }),
      )
      .mockResolvedValueOnce(response());

    await requestPinnedMonitorTarget(
      { url: 'http://monitor.example/', headers: { 'X-Api-Key': 'secret' } },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );

    expect(
      AxiosHeaders.from(execute.mock.calls[1][0].headers as AxiosHeaders).get(
        'x-api-key',
      ),
    ).toBe('secret');
  });

  it('keeps Content-Type on a cross-origin 307 that resends the body', async () => {
    (mockLookup as jest.Mock).mockResolvedValue([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(
        response(307, { location: 'https://other.example/' }),
      )
      .mockResolvedValueOnce(response());

    await requestPinnedMonitorTarget(
      {
        url: 'https://monitor.example/',
        method: 'POST',
        data: '{"a":1}',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'secret' },
      },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );

    const sent = execute.mock.calls[1][0];
    const headers = AxiosHeaders.from(sent.headers as AxiosHeaders);
    expect(sent.data).toBe('{"a":1}');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-api-key')).toBeUndefined();
  });

  it('shares one wall-clock signal across every redirect hop', async () => {
    (mockLookup as jest.Mock).mockResolvedValue([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(response(302, { location: '/b' }))
      .mockResolvedValueOnce(response(302, { location: '/c' }))
      .mockResolvedValueOnce(response());

    await requestPinnedMonitorTarget(
      { url: 'https://monitor.example/a', timeout: 5000 },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );

    const signals = execute.mock.calls.map(
      ([config]) => (config as AxiosRequestConfig).signal,
    );
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
    expect(signals[2]).toBe(signals[0]);
  });

  it('keeps user headers on same-origin redirects', async () => {
    (mockLookup as jest.Mock).mockResolvedValue([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(response(302, { location: '/next' }))
      .mockResolvedValueOnce(response());

    await requestPinnedMonitorTarget(
      { url: 'https://monitor.example/', headers: { 'X-Api-Key': 'secret' } },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );

    expect(
      AxiosHeaders.from(execute.mock.calls[1][0].headers as AxiosHeaders).get(
        'x-api-key',
      ),
    ).toBe('secret');
  });

  it('refuses metadata addresses even when internal targets are allowed', async () => {
    const execute = jest.fn();
    await expect(
      requestPinnedMonitorTarget(
        { url: 'http://169.254.169.254/latest/meta-data' },
        { allowInternalTargets: true, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow('private or reserved');
    expect(execute).not.toHaveBeenCalled();
  });

  it('aborts a DNS lookup that outlives the check deadline', async () => {
    (mockLookup as jest.Mock).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const execute = jest.fn();
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://slow-dns.example/', timeout: 20 },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('bounds a slow-drip response with a wall-clock abort signal', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest.fn(
      (config: AxiosRequestConfig) =>
        new Promise<AxiosResponse>((_resolve, reject) => {
          (config.signal as AbortSignal).addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );

    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/', timeout: 20 },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow('aborted');
  });

  // A retry runs on the remaining budget in seconds, which times 1000 is not always a whole number.
  it('accepts a fractional timeout', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest.fn().mockResolvedValueOnce(response());
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/', timeout: 29_000.5 },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).resolves.toMatchObject({ status: 200 });
  });

  it.each([
    [30_000, 2000],
    [3000, 1000],
  ])(
    'leaves a %s ms check time for the next address after a %s ms attempt',
    async (timeout, attempt) => {
      (mockLookup as jest.Mock).mockResolvedValueOnce([
        { address: '203.0.114.10', family: 4 },
      ]);
      const execute = jest.fn().mockResolvedValueOnce(response());
      await requestPinnedMonitorTarget(
        { url: 'https://monitor.example/', timeout },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      );
      const config = execute.mock.calls[0][0] as AxiosRequestConfig;
      for (const agent of [config.httpAgent, config.httpsAgent])
        expect(agent).toMatchObject({
          options: { autoSelectFamilyAttemptTimeout: attempt },
        });
    },
  );

  // The URL check before this only reads the hostname as written; these are what keep names and hops safe.
  it.each([
    ['loopback', '127.0.0.1', 4],
    ['private', '10.0.0.5', 4],
    ['private', '172.16.0.1', 4],
    ['private', '192.168.1.1', 4],
    ['shared', '100.64.0.1', 4],
    ['link-local', '169.254.10.1', 4],
    ['metadata', '169.254.169.254', 4],
    ['loopback', '::1', 6],
    ['unique local', 'fd12::1', 6],
    ['link-local', 'fe80::1', 6],
    ['mapped private', '::ffff:10.0.0.5', 6],
  ])(
    'refuses a public-looking name that resolves to a %s address %s',
    async (_kind, address, family) => {
      (mockLookup as jest.Mock).mockResolvedValueOnce([{ address, family }]);
      const execute = jest.fn();
      await expect(
        requestPinnedMonitorTarget(
          { url: 'https://localhost.example.com/' },
          { allowInternalTargets: false, maxRedirects: 5 },
          execute,
        ),
      ).rejects.toThrow('private or reserved');
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    'https://user@example.com/',
    'https://user:pass@example.com/a@b',
    'ftp://example.com/',
    'file:///etc/passwd',
  ])('never sends %s', async (url) => {
    const execute = jest.fn();
    await expect(
      requestPinnedMonitorTarget(
        { url },
        { allowInternalTargets: true, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow(/credentials|HTTP or HTTPS/);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://169.254.169.254/latest/meta-data',
    'ftp://example.com/',
    'https://user:pass@example.com/',
  ])('refuses a redirect to %s', async (location) => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest
      .fn()
      .mockResolvedValueOnce(response(302, { location }));
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow(/private or reserved|unsupported URL/);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('retains the explicit internal-target opt-in', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '10.0.0.5', family: 4 },
    ]);
    const execute = jest.fn().mockResolvedValueOnce(response());

    await expect(
      requestPinnedMonitorTarget(
        { url: 'http://internal.example/health' },
        { allowInternalTargets: true, maxRedirects: 5 },
        execute,
      ),
    ).resolves.toMatchObject({ status: 200 });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('pinned HTTP monitor request failover and error classes', () => {
  beforeEach(() => jest.clearAllMocks());

  it('offers every vetted address to the agent, IPv4 first, with family selection on', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '2606:2800:220:1::1', family: 6 },
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest.fn(async (config: AxiosRequestConfig) => {
      const agent = config.httpsAgent as {
        options: {
          autoSelectFamily?: boolean;
          lookup: (
            host: string,
            options: unknown,
            callback: (error: unknown, addresses: unknown) => void,
          ) => void;
        };
      };
      expect(agent.options.autoSelectFamily).toBe(true);
      const callback = jest.fn();
      agent.options.lookup('monitor.example', { all: true }, callback);
      expect(callback).toHaveBeenCalledWith(null, [
        { address: '203.0.114.10', family: 4 },
        { address: '2606:2800:220:1::1', family: 6 },
      ]);
      return response();
    });

    await requestPinnedMonitorTarget(
      { url: 'https://monitor.example/' },
      { allowInternalTargets: false, maxRedirects: 5 },
      execute,
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('refuses the whole set when any address is private, so failover cannot reach it', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([
      { address: '203.0.114.10', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
      { address: 'fd00::1', family: 6 },
    ]);
    const execute = jest.fn();
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toThrow('private or reserved');
    expect(execute).not.toHaveBeenCalled();
  });

  it('gives an empty DNS answer the ENOTFOUND code', async () => {
    (mockLookup as jest.Mock).mockResolvedValueOnce([]);
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        jest.fn(),
      ),
    ).rejects.toMatchObject({ code: 'ENOTFOUND' });
  });

  it.each([
    ['http://[bad'],
    ['ftp://files.example/'],
    ['https://user:pw@other.example/'],
  ])('rejects redirect %s as a redirect error', async (location) => {
    (mockLookup as jest.Mock).mockResolvedValue([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest.fn().mockResolvedValue(response(302, { location }));
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 5 },
        execute,
      ),
    ).rejects.toBeInstanceOf(MonitorRedirectError);
  });

  it('raises a redirect error when the hop limit is exceeded', async () => {
    (mockLookup as jest.Mock).mockResolvedValue([
      { address: '203.0.114.10', family: 4 },
    ]);
    const execute = jest
      .fn()
      .mockResolvedValue(response(302, { location: '/again' }));
    await expect(
      requestPinnedMonitorTarget(
        { url: 'https://monitor.example/' },
        { allowInternalTargets: false, maxRedirects: 2 },
        execute,
      ),
    ).rejects.toBeInstanceOf(MonitorRedirectError);
    expect(execute).toHaveBeenCalledTimes(3);
  });
});

describe('resolvePublicAddress', () => {
  beforeEach(() => mockLookup.mockReset());

  it('prefers IPv4 and returns the address the caller must connect to', async () => {
    mockLookup.mockResolvedValue([
      { address: '2606:2800:220:1::1', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ] as never);
    await expect(resolvePublicAddress('example.com', false)).resolves.toEqual({
      address: '93.184.216.34',
      family: 4,
    });
  });

  it.each(['10.0.0.5', '169.254.169.254', 'fd00::1', '::ffff:127.0.0.1'])(
    'refuses a hostname that resolves to %s',
    async (address) => {
      mockLookup.mockResolvedValue([
        { address, family: address.includes(':') ? 6 : 4 },
      ] as never);
      await expect(
        resolvePublicAddress('rebind.example.com', false),
      ).rejects.toThrow('private or reserved networks');
    },
  );

  it('refuses a private literal without a DNS lookup and allows it when opted in', async () => {
    await expect(resolvePublicAddress('192.168.1.1', false)).rejects.toThrow();
    await expect(resolvePublicAddress('192.168.1.1', true)).resolves.toEqual({
      address: '192.168.1.1',
      family: 4,
    });
    expect(mockLookup).not.toHaveBeenCalled();
  });
});

describe('vettedLookup', () => {
  beforeEach(() => mockLookup.mockReset());

  it('falls back across vetted addresses without another DNS lookup', async () => {
    const { createServer: createTcpServer, connect } = await import('node:net');
    const server = createTcpServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '::1', resolve));
    const { port } = server.address() as { port: number };
    mockLookup.mockResolvedValue([
      // Refused (the server listens on ::1 only), then the reachable address.
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ] as never);
    try {
      const lookup = await vettedLookup('dual.example.com', true);
      await new Promise<void>((resolve, reject) => {
        const socket = connect({
          host: 'dual.example.com',
          port,
          lookup,
          autoSelectFamily: true,
        });
        socket.once('connect', () => {
          expect(socket.remoteAddress).toBe('::1');
          socket.destroy();
          resolve();
        });
        socket.once('error', reject);
      });
      expect(mockLookup).toHaveBeenCalledTimes(1);
    } finally {
      server.close();
    }
  });

  it('refuses before connecting when any resolved address is private', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ] as never);
    await expect(vettedLookup('mixed.example.com', false)).rejects.toThrow(
      'private or reserved networks',
    );
  });

  it('gives up on a resolver that never answers once the check timeout passes', async () => {
    mockLookup.mockReturnValue(new Promise(() => undefined) as never);
    await expect(
      vettedLookup('hung.example.com', false, 20),
    ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
  });

  it('gives up on a hung resolver for a UDP probe address too', async () => {
    mockLookup.mockReturnValue(new Promise(() => undefined) as never);
    await expect(
      resolvePublicAddress('hung.example.com', false, 20),
    ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
  });
});
