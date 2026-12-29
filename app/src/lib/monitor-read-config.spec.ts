import { monitorConfigForRead, monitorTargetForRead, monitorResultDetailsForRead, monitorResultForRead } from './monitor-read-config';
import type { MonitorConfig } from '@/db/schema';

const config: MonitorConfig = {
  method: 'POST', enableSslCheck: true,
  auth: { type: 'basic', username: 'user', password: 'private-password' },
  headers: { Authorization: 'Bearer private-token', 'X-Custom': 'private-key' },
  body: 'private-body',
};

describe('monitor configuration reads', () => {
  it('removes credentials and request payloads from viewer responses without mutation', () => {
    expect(monitorConfigForRead(config, false)).toEqual({
      method: 'POST', enableSslCheck: true, auth: { type: 'basic' },
    });
    expect(config.auth?.password).toBe('private-password');
    expect(config.headers?.Authorization).toContain('private-token');
  });
  it('preserves the complete edit payload for updaters', () => {
    expect(monitorConfigForRead(config, true)).toBe(config);
  });
  it('removes bearer tokens and handles absent configuration', () => {
    expect(monitorConfigForRead({ auth: { type: 'bearer', token: 'private' } }, false))
      .toEqual({ auth: { type: 'bearer' } });
    expect(monitorConfigForRead(null, false)).toBeNull();
  });
  it('keeps auth type "none" and omits auth when absent', () => {
    expect(monitorConfigForRead({ auth: { type: 'none' } }, false)).toEqual({ auth: { type: 'none' } });
    expect(monitorConfigForRead({ method: 'GET' }, false)).not.toHaveProperty('auth');
  });
  it('drops undeclared keys that may hold secrets in legacy rows', () => {
    const legacy = { method: 'GET', apiKey: 'private', customSecret: { nested: 'private' } } as MonitorConfig;
    expect(monitorConfigForRead(legacy, false)).toEqual({ method: 'GET' });
  });
  it('ignores a malformed auth value instead of throwing', () => {
    const malformed = { method: 'GET', auth: 'private-string' } as unknown as MonitorConfig;
    expect(monitorConfigForRead(malformed, false)).toEqual({ method: 'GET' });
  });
  it('preserves every non-secret field the monitor views and filters read', () => {
    const full: MonitorConfig = {
      method: 'PUT', expectedStatusCodes: '200-299', keywordInBody: 'ok', keywordInBodyShouldBePresent: false,
      port: 443, protocol: 'tcp',
      expectClosed: true, enableSslCheck: true, sslDaysUntilExpirationWarning: 14, sslCheckFrequencyHours: 12,
      sslLastCheckedAt: '2026-01-01T00:00:00.000Z', timeoutSeconds: 10, regions: ['eu-central'],
      sslCertificate: { valid: true, daysRemaining: 40, host: 'example.com' },
      locationConfig: { enabled: true, locations: ['eu-central'], threshold: 1, strategy: 'any' },
      retryStrategy: { maxRetries: 1, backoffFactor: 2 }, alertChannels: ['channel-1'],
      testId: '00000000-0000-4000-8000-000000000001', testTitle: 'Checkout',
      playwrightOptions: { headless: true, timeout: 30000, retries: 0 },
    };
    expect(monitorConfigForRead({ ...full, headers: { A: 'b' }, body: 'x', auth: { type: 'none' } }, false))
      .toEqual({ ...full, auth: { type: 'none' } });
  });
});

describe('monitor target reads', () => {
  const secretUrl = 'https://user:pa55@example.com/health?api_key=abc123&page=2&token=xyz';

  it('masks embedded credentials and secret query values for viewers only', () => {
    const masked = monitorTargetForRead(secretUrl, false);
    for (const secret of ['user', 'pa55', 'abc123', 'xyz']) expect(masked).not.toContain(secret);
    expect(masked).toContain('example.com/health');
    expect(masked).toContain('page=2');
    expect(monitorTargetForRead(secretUrl, true)).toBe(secretUrl);
  });
  it('returns targets without credentials exactly unchanged', () => {
    for (const target of ['https://example.com/a?b=1', 'HTTP://Example.com', 'example.com', '10.0.0.1', 'not a url', 'https://', '']) {
      expect(monitorTargetForRead(target, false)).toBe(target);
    }
    expect(monitorTargetForRead(null, false)).toBeNull();
    expect(monitorTargetForRead(undefined, false)).toBeUndefined();
  });
  it('keeps measurement and limit parameters that merely mention a token', () => {
    const target = 'https://example.com/stream?first_token_ms=800&max_tokens=64&access_token=xyz&token_max=s3cr3t&auth_sec=abc';
    const masked = monitorTargetForRead(target, false);
    expect(masked).toContain('first_token_ms=800');
    expect(masked).toContain('max_tokens=64');
    // A non-numeric value under such a name stays masked.
    for (const secret of ['xyz', 's3cr3t', 'abc']) expect(masked).not.toContain(secret);
  });
  it('marks masked userinfo so it is recognizable', () => {
    expect(monitorTargetForRead('https://user:pa55@example.com/', false)).toBe('https://REDACTED@example.com/');
  });
  it('masks userinfo even when only a username is present', () => {
    expect(monitorTargetForRead('https://deploy-token@example.com/x', false)).not.toContain('deploy-token');
  });
  it('masks authorization, key-style and jwt parameter names', () => {
    for (const name of ['authorization', 'access_key', 'private-key', 'client_key', 'pass', 'jwt', 'X-Amz-Signature', 'accessToken']) {
      const masked = monitorTargetForRead(`https://example.com/?${name}=private-value`, false);
      expect(masked).not.toContain('private-value');
    }
  });
  it('masks credentials hidden behind malformed prefixes, fragments and extra parameter names', () => {
    for (const target of [
      ' https://u:private-value@h.example/', 'https:/u:private-value@h.example/', 'https:u:private-value@h.example/',
      'https://h.example/#access_token=private-value', 'https://h.example/?otp=private-value',
      'https://h.example/?sid=private-value', 'https://h.example/?appkey=private-value', 'https://h.example/?ticket=private-value',
    ]) {
      expect(monitorTargetForRead(target, false)).not.toContain('private-value');
    }
  });
  it('leaves non-http schemes and plain fragments alone', () => {
    for (const target of ['localhost:3000', 'ftp://u:p@h.example/', 'https://h.example/docs#section-2']) {
      expect(monitorTargetForRead(target, false)).toBe(target);
    }
  });
  it('keeps author and authority parameters visible', () => {
    for (const name of ['author', 'authors', 'authority', 'page']) {
      const target = `https://example.com/?${name}=visible`;
      expect(monitorTargetForRead(target, false)).toBe(target);
    }
  });
  it('does not treat unrelated parameters such as author as secret', () => {
    expect(monitorTargetForRead('https://example.com/?author=jo', false)).toBe('https://example.com/?author=jo');
  });
});

describe('monitor result detail reads', () => {
  const details = {
    statusCode: 200,
    responseHeaders: {
      'content-type': 'text/html', 'Set-Cookie': ['sid=private-session; HttpOnly'] as unknown as string,
      authorization: 'private-auth', 'x-api-key': 'private-key', 'X-CSRF-Token': 'private-csrf',
      'cache-control': 'no-store',
    },
  };

  it('replaces sensitive header values but keeps the field shape and other headers', () => {
    const out = monitorResultDetailsForRead(details);
    expect(JSON.stringify(out)).not.toMatch(/private-/);
    expect(out.responseHeaders).toMatchObject({
      'content-type': 'text/html', 'cache-control': 'no-store', 'Set-Cookie': '[REDACTED]', authorization: '[REDACTED]',
    });
    expect(out.statusCode).toBe(200);
    expect(details.responseHeaders.authorization).toBe('private-auth');
  });
  it('redacts additional credential-style header names', () => {
    const out = monitorResultDetailsForRead({ responseHeaders: { 'X-Auth': 'private-a', 'x-jwt': 'private-b', 'X-Hub-Signature': 'private-c', 'x-password': 'private-d', 'x-request-id': 'visible' } });
    expect(JSON.stringify(out)).not.toMatch(/private-/);
    expect(out.responseHeaders).toMatchObject({ 'x-request-id': 'visible' });
  });
  it('hides the code of a login redirect in results stored before it was cut at the source', () => {
    const out = monitorResultDetailsForRead({ responseHeaders: {
      Location: 'https://user:private-pass@auth.example/signin?code=private-code', refresh: '0; url=/done#token=private-token', 'content-location': '/a?b=c',
    } });
    expect(out.responseHeaders).toEqual({ Location: 'https://auth.example/signin?[REDACTED]', refresh: '0; url=/done#[REDACTED]', 'content-location': '/a?b=c' });
    expect(monitorResultDetailsForRead(out)).toEqual(out);
  });
  it('returns details without headers, and null or undefined, untouched', () => {
    const plain = { statusCode: 500, errorMessage: 'boom' };
    expect(monitorResultDetailsForRead(plain)).toBe(plain);
    expect(monitorResultDetailsForRead(null)).toBeNull();
    expect(monitorResultDetailsForRead(undefined)).toBeUndefined();
  });
});

describe('monitorResultForRead', () => {
  const stored = 'http://rustfs:9000/test-results/run-1/report/index.html';

  it('replaces stored report URLs with the app report route', () => {
    const result = monitorResultForRead({ details: { reportUrl: stored, errorMessage: 'x' }, testExecutionId: 'run-1', testReportS3Url: stored });
    expect(result.testReportS3Url).toBe('/api/test-results/run-1/report/index.html');
    expect(result.details).toEqual({ reportUrl: '/api/test-results/run-1/report/index.html', errorMessage: 'x' });
  });

  it('drops report URLs it cannot route and leaves details without one alone', () => {
    const result = monitorResultForRead({ details: { reportUrl: stored }, testExecutionId: null, testReportS3Url: stored });
    expect(JSON.stringify(result)).not.toContain('rustfs');
    const plain = { details: { statusCode: 200 }, testExecutionId: null, testReportS3Url: null };
    expect(monitorResultForRead(plain).details).toBe(plain.details);
  });

  it('masks code, pw and sk query values', () => {
    const masked = monitorTargetForRead('https://h.example.com/cb?code=aaa&pw=bbb&sk=ccc&q=ok', false);
    expect(masked).not.toMatch(/aaa|bbb|ccc/);
    expect(masked).toContain('q=ok');
  });
});

describe('AI endpoint config reads', () => {
  const ai: MonitorConfig = {
    aiEndpoint: { model: 'gpt-4o-mini', secretKey: 'OPENAI_KEY', prompt: 'private prompt', firstTokenTimeoutMs: 9000 },
    aiEndpointState: { lastServedModel: 'gpt-4o-mini-2024' },
    auth: { type: 'bearer', secretKey: 'TOKEN_NAME' },
  };
  it('hides prompt and secret name from viewers, keeps model, limits and worker state', () => {
    const read = monitorConfigForRead(ai, false)!;
    expect(read.aiEndpoint).toEqual({ model: 'gpt-4o-mini', firstTokenTimeoutMs: 9000 });
    expect(read.aiEndpointState).toEqual({ lastServedModel: 'gpt-4o-mini-2024' });
    expect(read.auth).toEqual({ type: 'bearer' });
    expect(JSON.stringify(read)).not.toMatch(/private prompt|OPENAI_KEY|TOKEN_NAME/);
  });
  it('gives updaters the complete AI endpoint config', () => {
    expect(monitorConfigForRead(ai, true)).toBe(ai);
  });
});

describe('MCP monitor config reads (B15)', () => {
  const mcp: MonitorConfig = {
    mcp: {
      auth: { type: 'header', headerName: 'X-Private-Header', secretKey: 'MCP_SECRET_NAME' },
      protocol: '2026',
      requiredTools: ['search_docs'],
      toolCall: { name: 'search_docs', arguments: { q: 'private-argument' }, expectText: 'ok' },
      slowMs: 2000,
    },
    mcpState: { detectedProtocol: '2026', baseline: { hash: 'h', takenAt: '2026-01-01T00:00:00.000Z', tools: [{ name: 'search_docs', fingerprint: 'f' }] } },
  };
  it('hides tool arguments, header name and secret name from viewers, keeps the rest and mcpState', () => {
    const read = monitorConfigForRead(mcp, false)!;
    expect(read.mcp).toEqual({
      auth: { type: 'header' },
      protocol: '2026',
      requiredTools: ['search_docs'],
      toolCall: { name: 'search_docs', expectText: 'ok' },
      slowMs: 2000,
    });
    expect(read.mcpState).toEqual(mcp.mcpState);
    expect(JSON.stringify(read)).not.toMatch(/private-argument|X-Private-Header|MCP_SECRET_NAME/);
  });
  it('handles a config without a tool call, gives updaters everything, and ignores a non-object', () => {
    expect(monitorConfigForRead({ mcp: { auth: { type: 'none' } } }, false)!.mcp).toEqual({ auth: { type: 'none' } });
    expect(monitorConfigForRead({ mcp: { auth: { type: 'none' }, toolCall: { name: 't' } } }, false)!.mcp).toEqual({ auth: { type: 'none' }, toolCall: { name: 't' } });
    expect(monitorConfigForRead(mcp, true)).toBe(mcp);
    expect(monitorConfigForRead({ mcp: 'x' } as unknown as MonitorConfig, false)).toEqual({});
  });
});
