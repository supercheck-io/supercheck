import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn().mockResolvedValue([{ address: '10.0.0.5', family: 4 }]),
}));

import {
  assertSecureApiUrl,
  exchangeRegistrationToken,
  heartbeatState,
  executePrivateAgentConnectorJob,
  leaseJob,
  processLeasedJob,
  trackAuthFailure,
  SUPPORTED_SRE_CONNECTOR_TYPES,
  unrunnableLeasedJob,
  type PrivateAgentConfig,
} from './private-agent-runner';

const baseJob = {
  id: '018f0000-0000-7000-8000-000000000001',
  jobClass: 'sre_connector_query' as const,
  connectorId: '018f0000-0000-7000-8000-000000000002',
  projectId: '018f0000-0000-7000-8000-000000000003',
  jobSpecHash: 'a'.repeat(64),
  leaseExpiresAt: '2026-06-22T10:00:00.000Z',
  credential: { credentialType: 'bearer_token', value: { secret: 'token' } },
  jobSpec: {
    jobClass: 'sre_connector_query' as const,
    connectorId: '018f0000-0000-7000-8000-000000000002',
    connectorType: 'prometheus' as const,
    endpointUrl: 'https://prometheus.internal',
    serviceId: 'service_1',
    query: 'up',
    timeWindow: {
      start: '2026-06-22T09:00:00.000Z',
      end: '2026-06-22T10:00:00.000Z',
    },
    budget: { maxRows: 5, maxBytes: 10_000, maxSeconds: 5, maxCost: 0 },
    filters: {},
  },
};

describe('private agent connector execution', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('executes Prometheus jobs and returns bounded evidence summaries', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              metric: { __name__: 'up', job: 'checkout' },
              values: [
                [1782120000, '1'],
                [1782120060, '3'],
                [1782120120, '2'],
              ],
            },
          ],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob(baseJob);

    expect(result).toMatchObject({ truncated: false });
    expect(result.resultHash).toHaveLength(64);
    expect(result.evidence[0]).toMatchObject({
      title: 'Prometheus metric: up',
      evidenceType: 'metric',
      summary: expect.stringMatching(
        /^3 samples returned for up; last=2 min=1 max=3 avg=2 \[labels: job=checkout\]$/,
      ),
      sourceUri: 'https://prometheus.internal/graph?g0.expr=up',
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/query_range'),
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
  });

  it('keeps small values, reports non-finite samples and handles empty series in Prometheus summaries', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              metric: { __name__: 'ratio' },
              values: [
                [1, '0.0004'],
                [2, '+Inf'],
                [3, 'NaN'],
              ],
            },
            { metric: { __name__: 'empty' }, values: [] },
            {
              metric: {
                dsn: 'postgres://svc:supersecretpassword1234567890@db.internal:5432/app',
              },
              values: [[1, '1']],
            },
            { metric: { __name__: 'bad' }, values: 'not-an-array' },
            { metric: { __name__: 'bad2' }, values: [null, [2, '0.99996']] },
          ],
        },
      }),
    });
    const result = await executePrivateAgentConnectorJob(baseJob);
    // A malformed series is summarised, not thrown, and availability-sized values keep their precision.
    expect(result.evidence[3].summary).toBe('0 samples returned for up');
    expect(result.evidence[4].summary).toBe(
      '2 samples returned for up (1 non-finite); last=0.99996 min=0.99996 max=0.99996 avg=0.99996',
    );
    expect(result.evidence[0].summary).toBe(
      '3 samples returned for up (2 non-finite); last=undefined (non-finite) min=0.0004 max=0.0004 avg=0.0004',
    );
    expect(result.evidence[1].summary).toBe('0 samples returned for up');
    expect(result.evidence[2].summary).not.toContain('supersecret');
  });

  it.each([
    ['2026-06-22T14:38:36+05:30', '2026-06-22T09:08:36.000Z'],
    ['2026-06-22T01:38:36-08:00', '2026-06-22T09:38:36.000Z'],
    ['2026-06-22T09:38:36Z', '2026-06-22T09:38:36.000Z'],
    ['not a date', baseJob.jobSpec.timeWindow.end],
  ])(
    'sends a GitHub commit dated %s to the app as UTC',
    async (date, expected) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          items: [{ sha: 'abc', commit: { message: 'fix', author: { date } } }],
        }),
      });
      const result = await executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: 'github',
          endpointUrl: null,
        },
      });
      expect(result.evidence[0].observedAt).toBe(expected);
    },
  );

  it('searches GitHub only within the investigation time window', async () => {
    const commit = (sha: string, committed: string, authored = committed) => ({
      sha,
      commit: {
        message: sha,
        author: { date: authored },
        committer: { date: committed },
      },
    });
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          commit('before the window', '2026-06-22T08:59:59Z'),
          commit(
            'written earlier, committed in the window',
            '2026-06-22T15:00:00+05:30',
            '2026-06-01T10:00:00Z',
          ),
          commit('after the window', '2026-06-22T10:00:01Z'),
        ],
      }),
    });
    global.fetch = fetchMock;

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'github',
        endpointUrl: null,
        query: 'repo:acme/checkout fix',
      },
    });

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(new URL(url).searchParams.get('q')).toBe(
      'repo:acme/checkout fix committer-date:2026-06-22T09:00:00.000Z..2026-06-22T10:00:00.000Z',
    );
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0]).toMatchObject({
      title: 'written earlier, committed in the window',
      observedAt: '2026-06-22T09:30:00.000Z',
    });
  });

  it('executes Kubernetes jobs without persisting raw pod payloads', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            metadata: { name: 'checkout-7d9c', namespace: 'payments' },
            status: {
              phase: 'Running',
              startTime: '2026-06-22T09:30:00.000Z',
              containerStatuses: [
                { name: 'app', ready: false, restartCount: 2 },
              ],
            },
          },
        ],
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'kubernetes',
        endpointUrl: 'https://kubernetes.default.svc',
        query: 'app=checkout',
        filters: { namespace: 'payments' },
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'Kubernetes pod: payments/checkout-7d9c',
      evidenceType: 'topology',
      summary: 'Phase Running - 2 restart(s) - Not ready: app',
    });
    expect(JSON.stringify(result.evidence)).not.toContain('containerStatuses');
  });

  it('asks Sentry only for issues seen in the time window', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => [] });
    global.fetch = fetchMock;
    const now = Date.now();
    await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'sentry',
        endpointUrl: 'https://sentry.example.com/api/0/projects/acme/api',
        query: 'is:unresolved',
        timeWindow: {
          start: new Date(now - 600 * 60_000 + 5_000).toISOString(),
          end: new Date(now - 300 * 60_000).toISOString(),
        },
      },
    });
    expect(
      new URL(fetchMock.mock.calls[0][0] as string).searchParams.get('query'),
    ).toBe('is:unresolved lastSeen:-600m firstSeen:+300m');
  });

  it.each([
    ['datadog', { events: [{ id: 1, title: 'Deploy', date_happened: 1e15 }] }],
    [
      'loki',
      {
        data: {
          resultType: 'streams',
          result: [{ stream: { app: 'a' }, values: [['1e30', 'boom']] }],
        },
      },
    ],
  ])(
    'keeps a %s result whose date is out of range',
    async (connectorType, body) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      const result = await executePrivateAgentConnectorJob({
        ...baseJob,
        credential: {
          credentialType: 'api_key',
          value: { apiKey: 'k', applicationKey: 'a', secret: 's' },
        },
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: connectorType as never,
          endpointUrl: 'https://source.example.com',
          query: '{app="a"}',
        },
      });
      expect(result.evidence[0].observedAt).toBe(
        baseJob.jobSpec.timeWindow.end,
      );
    },
  );

  it('keeps a quoted CloudWatch value with spaces in one piece', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(
        new Response(
          '<GetMetricDataResponse><GetMetricDataResult></GetMetricDataResult></GetMetricDataResponse>',
        ),
      );
    global.fetch = fetchMock;
    await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'api_key',
        value: { apiKey: 'AKIA_TEST', secret: 'cloudwatch_secret' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'aws_cloudwatch',
        endpointUrl: 'https://monitoring.us-east-1.amazonaws.com',
        query:
          'namespace:"My App/Orders" metric:Latency dimension:"Queue Name=high priority"',
      },
    });
    const sent = new URLSearchParams(fetchMock.mock.calls[0][1].body as string);
    expect([...sent.values()]).toEqual(
      expect.arrayContaining(['My App/Orders', 'Queue Name', 'high priority']),
    );
  });

  it('executes Sentry jobs and returns issue summaries', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        {
          id: '123',
          shortId: 'API-1',
          title: 'Checkout regression',
          culprit: 'checkout.api',
          permalink: 'https://sentry.example.com/issues/123',
          level: 'error',
          status: 'unresolved',
          count: 42,
          lastSeen: '2026-06-22T09:55:00.000Z',
          entries: [{ data: { values: ['raw stack omitted from summary'] } }],
        },
      ],
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'sentry',
        endpointUrl: 'https://sentry.example.com/api/0/projects/acme/api',
        query: 'is:unresolved',
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'Sentry issue: Checkout regression',
      evidenceType: 'event',
      observedAt: '2026-06-22T09:55:00.000Z',
    });
    expect(JSON.stringify(result.evidence)).not.toContain('raw stack');
  });

  it.each([
    [
      'sentry',
      [
        {
          id: '1',
          title: `boom sk-test-0123456789abcdef ${'x'.repeat(600)}`,
          permalink: `https://s.example.com/sk-test-0123456789abcdef/${'p'.repeat(1200)}`,
          culprit: 'sk-test-0123456789abcdef',
        },
      ],
    ],
    [
      'grafana',
      [
        {
          title: `   `,
          url: `/d/sk-test-0123456789abcdef/${'g'.repeat(1200)}`,
        },
      ],
    ],
    [
      'github',
      {
        items: [
          {
            sha: 'abc',
            html_url: `https://github.com/sk-test-0123456789abcdef/${'h'.repeat(1200)}`,
            commit: { message: '' },
          },
        ],
      },
    ],
  ] as const)(
    'clips and redacts %s evidence to the result schema',
    async (connectorType, body) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => body,
      });

      const result = await executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType,
          endpointUrl: 'https://connector.example.com',
        },
        credential: {
          credentialType: 'bearer_token',
          value: { secret: 'sk-test-0123456789abcdef' },
        },
      });

      const [evidence] = result.evidence;
      expect(evidence.title.length).toBeLessThanOrEqual(500);
      expect(evidence.title.trim()).not.toBe('');
      expect(evidence.sourceUri.length).toBeLessThanOrEqual(1000);
      expect(evidence.summary.length).toBeLessThanOrEqual(2000);
      expect(JSON.stringify(result.evidence)).not.toContain(
        'sk-test-0123456789abcdef',
      );
    },
  );

  it('hashes evidence from sanitized fields, so items differing only in a redacted secret match', async () => {
    const run = async (secret: string) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              sha: 'abc',
              html_url: 'https://github.com/o/r/commit/abc',
              commit: { message: `deploy with ${secret}` },
            },
          ],
        }),
      });
      const result = await executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: 'github',
          endpointUrl: 'https://api.github.com',
        },
      });
      return result.evidence[0];
    };
    const a = await run('sk-aaaaaaaaaaaaaaaaaaaaaaaa');
    const b = await run('sk-bbbbbbbbbbbbbbbbbbbbbbbb');
    expect(a.title).toBe(b.title);
    expect(a.resultHash).toBe(b.resultHash);
  });

  it('executes Datadog jobs with API and application key headers', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        events: [
          {
            id: 99,
            title: 'High latency',
            text: 'p95 latency breach',
            date_happened: 1782122100,
            alert_type: 'error',
            source: 'monitor',
            host: 'checkout-1',
          },
        ],
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'api_key',
        value: { apiKey: 'dd_api', applicationKey: 'dd_app' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'datadog',
        endpointUrl: 'https://api.datadoghq.com',
        query: 'service:checkout',
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'Datadog event: High latency',
      evidenceType: 'event',
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/events'),
      expect.objectContaining({
        headers: expect.objectContaining({
          'DD-API-KEY': 'dd_api',
          'DD-APPLICATION-KEY': 'dd_app',
        }),
      }),
    );
  });

  it('clips and redacts oversized Datadog titles and source URLs to the result schema limits', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        events: [
          {
            id: 7,
            title: `leak dd_api_secret_value ${'x'.repeat(900)}`,
            url: `https://app.datadoghq.com/e?k=dd_api_secret_value&${'y'.repeat(2000)}`,
          },
        ],
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'api_key',
        value: { apiKey: 'dd_api_secret_value', applicationKey: 'dd_app' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'datadog',
        endpointUrl: 'https://api.datadoghq.com',
        query: 'service:checkout',
      },
    });

    const [evidence] = result.evidence;
    expect(evidence.title.length).toBeLessThanOrEqual(500);
    expect(evidence.sourceUri.length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(result.evidence)).not.toContain(
      'dd_api_secret_value',
    );
  });

  it('redacts a Datadog secret that straddles the 180-character text cut', async () => {
    const secret = 'straddle_secret_value';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        events: [{ id: 8, title: 't', text: `${'a'.repeat(170)}${secret}` }],
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'api_key',
        value: { apiKey: secret, applicationKey: 'dd_app' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'datadog',
        endpointUrl: 'https://api.datadoghq.com',
        query: 'service:checkout',
      },
    });

    expect(result.evidence[0].summary).not.toContain(secret.slice(0, 10));
  });

  it('redacts the trimmed form of a credential stored with surrounding whitespace', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        events: [{ id: 9, title: 'echo trimmed_key_value', text: 'x' }],
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'api_key',
        value: { apiKey: '  trimmed_key_value\n', applicationKey: 'dd_app' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'datadog',
        endpointUrl: 'https://api.datadoghq.com',
        query: 'service:checkout',
      },
    });

    expect(JSON.stringify(result.evidence)).not.toContain('trimmed_key_value');
  });

  it('redacts numeric secrets and tolerates a credential with a lone surrogate', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              stream: { pin: '98765432' },
              values: [['1782120000000000000', 'error']],
            },
          ],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'bearer_token',
        value: { secret: 98765432, note: 'bad\uD800' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        query: '{app="checkout"}',
      },
    } as unknown as Parameters<typeof executePrivateAgentConnectorJob>[0]);

    expect(result.evidence[0].summary).not.toContain('98765432');
  });

  it('evaluates an instant Loki count once at the window end and reads it as a metric, not a log line', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          resultType: 'vector',
          result: [{ metric: {}, value: [1782120000, '42'] }],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        query: 'sum(count_over_time({app="checkout"} [15m]))',
        instant: true,
      },
    } as unknown as Parameters<typeof executePrivateAgentConnectorJob>[0]);

    const url = new URL((global.fetch as jest.Mock).mock.calls[0][0] as string);
    expect(url.pathname).toBe('/loki/api/v1/query');
    expect(url.searchParams.get('time')).toBe(
      String(new Date(baseJob.jobSpec.timeWindow.end).getTime() * 1_000_000),
    );
    expect(url.searchParams.has('start')).toBe(false);
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0]).toMatchObject({
      evidenceType: 'metric',
      title: 'Loki statistic: 42',
      observedAt: new Date(1782120000 * 1000).toISOString(),
    });
  });

  it('summarizes each Loki matrix series once with second timestamps', async () => {
    const values = Array.from({ length: 50 }, (_, i) => [
      1782120000 + i * 60,
      i === 49 ? '9' : '1',
    ]);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          resultType: 'matrix',
          result: [
            { metric: { route: '/' }, values },
            { metric: { route: '/health' }, values: values.slice(0, 10) },
          ],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        query:
          'sum by (route) (count_over_time({app="checkout"} |= "error" [5m]))',
      },
    });

    expect((global.fetch as jest.Mock).mock.calls[0][0] as string).toContain(
      '/loki/api/v1/query_range',
    );
    expect(result.evidence.map((item) => item.title)).toEqual([
      'Loki statistic: route=/',
      'Loki statistic: route=/health',
    ]);
    expect(result.evidence[0].summary).toMatch(
      /^50 samples returned .*last=9 min=1 max=9 avg=1\.16/,
    );
    expect(result.evidence[0].observedAt).toBe(
      new Date((1782120000 + 49 * 60) * 1000).toISOString(),
    );
    expect(result.truncated).toBe(false);
  });

  it('clips and redacts Loki label summaries and source URLs', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              stream: { auth: 'loki_secret_value', big: 'z'.repeat(3000) },
              values: [
                ['1782120000000000000', 'error: boom'],
                ['1782120001000000000', 'error: boom'],
              ],
            },
          ],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'bearer_token',
        value: { secret: 'loki_secret_value' },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        // At the 500-char job query cap, URL encoding pushes the URI past 1000 and the clip drops &ts=.
        query: `{app="checkout"} |= "${'" | "'.repeat(95)}"`.slice(0, 500),
      },
    });

    const [first, second] = result.evidence;
    expect(first.summary.length).toBeLessThanOrEqual(2000);
    expect(first.sourceUri.length).toBeLessThanOrEqual(1000);
    expect(first.summary).not.toContain('loki_secret_value');
    // Same text, different timestamps: the ids must stay distinct after the URI is clipped.
    expect(first.sourceUri).toBe(second.sourceUri);
    expect(first.id).not.toBe(second.id);
  });

  it('redacts the URL-encoded form of a credential in an Elasticsearch source URI and _id title', async () => {
    const secret = 'es+secret/value=';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        hits: { hits: [{ _id: `doc-${secret}`, _index: 'logs', _source: {} }] },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: { credentialType: 'bearer_token', value: { secret } },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'elasticsearch',
        endpointUrl: 'https://es.internal',
        query: 'level:error',
      },
    });

    const serialized = JSON.stringify(result.evidence);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(encodeURIComponent(secret));
  });

  it('executes Loki jobs and flattens log streams into bounded evidence', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              stream: { service: 'checkout', level: 'error' },
              values: [['1782122100000000000', 'error checkout timeout']],
            },
          ],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        query: '{service="checkout"} |= "error"',
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'Loki log: error checkout timeout',
      evidenceType: 'log',
      summary: 'service=checkout, level=error - error',
    });
  });

  it('redacts a token before clipping Loki titles, so a cut cannot leave a partial secret', async () => {
    const token = `ghp_${'A'.repeat(36)}`;
    // Pad so the 160-character cut falls inside the token.
    const line = `${'x'.repeat(150)} ${token}`;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [{ stream: {}, values: [['1782122100000000000', line]] }],
        },
      }),
    });
    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        query: '{service="checkout"}',
      },
    });
    expect(JSON.stringify(result.evidence)).not.toContain('ghp_A');
  });

  it('redacts the connector credential value from Loki evidence even without a token format', async () => {
    const secret = 'plain-credential-no-token-format';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              stream: {},
              values: [['1782122100000000000', `auth failed for ${secret}`]],
            },
          ],
        },
      }),
    });
    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: { credentialType: 'bearer_token', value: { secret } },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'loki',
        endpointUrl: 'https://loki.internal',
        query: '{service="checkout"}',
      },
    });
    expect(JSON.stringify(result.evidence)).not.toContain(secret);
    expect(result.evidence[0].title).toContain('[REDACTED]');
  });

  it('executes Elasticsearch jobs without returning raw documents', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        hits: {
          hits: [
            {
              _id: 'doc-1',
              _index: 'logs-checkout',
              _score: 12.5,
              _source: {
                '@timestamp': '2026-06-22T09:58:00.000Z',
                message: 'error processing payment',
                service: { name: 'checkout' },
                log: { level: 'error' },
                stacktrace: 'sensitive raw stack omitted',
              },
            },
          ],
        },
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'elasticsearch',
        endpointUrl: 'https://elasticsearch.internal',
        query: 'error',
        filters: { index: 'logs-checkout' },
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'Elasticsearch log: error processing payment',
      evidenceType: 'log',
      observedAt: '2026-06-22T09:58:00.000Z',
    });
    expect(JSON.stringify(result.evidence)).not.toContain(
      'sensitive raw stack',
    );
  });

  it.each([
    [
      'ApiKey',
      Buffer.from('VuaCfGcBCdbkQm-e5aOx:ui2lp2axTNmsyakw9tvNnw').toString(
        'base64',
      ),
    ],
    ['Bearer', 'token'],
  ])('authenticates to Elasticsearch with %s', async (scheme, secret) => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ hits: { hits: [] } }),
    });
    await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: { credentialType: 'api_key', value: { secret } },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'elasticsearch',
        endpointUrl: 'https://elasticsearch.internal',
      },
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `${scheme} ${secret}`,
        }),
      }),
    );
  });

  it('executes Tempo jobs and preserves trace evidence shape', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        traces: [
          {
            traceID: 'trace-1',
            rootServiceName: 'checkout',
            rootTraceName: 'POST /checkout',
            startTimeUnixNano: '1782122100000000000',
            durationMs: 1450,
            serviceStats: { checkout: {}, payments: {} },
          },
        ],
      }),
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'tempo',
        endpointUrl: 'https://tempo.internal',
        query: 'service:checkout minDuration:1s',
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'Tempo trace: checkout POST /checkout',
      evidenceType: 'trace',
      summary: expect.stringContaining('duration 1.45s'),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/search'),
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  it('marks a Tempo trace as failed from its error spans, not from a name with error in it', async () => {
    const spans = (key: string, stringValue: string) => ({
      spanSets: [
        { spans: [{ attributes: [{ key, value: { stringValue } }] }] },
      ],
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        traces: [
          { traceID: 'a', rootServiceName: 'web', ...spans('status', 'ok') },
          { traceID: 'b', rootTraceName: 'error page', ...spans('status', '') },
          { traceID: 'c', serviceStats: { api: { errorCount: 2 } } },
          { traceID: 'd', ...spans('status', 'error') },
        ],
      }),
    });
    const { evidence } = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: { ...baseJob.jobSpec, connectorType: 'tempo', query: '{}' },
    });
    expect(
      evidence.map(({ summary }) => summary.split(' - ').includes('error')),
    ).toEqual([false, false, true, true]);
  });

  it('reads an Elasticsearch time stored as a number', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        hits: {
          hits: [
            {
              _id: '1',
              _source: {
                '@timestamp': Date.parse('2026-06-22T09:58:00.000Z'),
                message: 'boom',
              },
            },
          ],
        },
      }),
    });
    const { evidence } = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: { ...baseJob.jobSpec, connectorType: 'elasticsearch' },
    });
    expect(evidence[0].observedAt).toBe('2026-06-22T09:58:00.000Z');
  });

  it('reads every CloudWatch metric page and marks an unfinished one truncated', async () => {
    const page = (value: number, minute: number, next?: string) =>
      new Response(
        `<GetMetricDataResponse><GetMetricDataResult>${next ? `<NextToken>${next}</NextToken>` : ''}<MetricDataResults><member><Id>m1</Id><Label>CPUUtilization</Label><StatusCode>${next ? 'PartialData' : 'Complete'}</StatusCode><Timestamps><member>2026-06-22T09:${minute}:00Z</member></Timestamps><Values><member>${value}</member></Values></member></MetricDataResults></GetMetricDataResult></GetMetricDataResponse>`,
      );
    const run = () =>
      executePrivateAgentConnectorJob({
        ...baseJob,
        credential: {
          credentialType: 'api_key',
          value: { apiKey: 'AKIA_TEST', secret: 'cloudwatch_secret' },
        },
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: 'aws_cloudwatch',
          endpointUrl: 'https://monitoring.us-east-1.amazonaws.com',
          query: 'namespace:AWS/EC2 metric:CPUUtilization',
        },
      });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(page(1, 59, 'token-2'))
      .mockResolvedValueOnce(page(99, 10));
    global.fetch = fetchMock;
    const complete = await run();
    expect(complete.truncated).toBe(false);
    expect(complete.evidence).toHaveLength(1);
    expect(Date.parse(complete.evidence[0].observedAt)).toBe(
      Date.parse('2026-06-22T09:59:00Z'),
    );
    expect(complete.evidence[0]).toMatchObject({
      summary:
        '2 datapoints - latest 1 - min 1 - max 99 at 2026-06-22T09:10:00Z - avg 50',
    });
    expect(fetchMock.mock.calls[1][1].body).toContain('NextToken=token-2');

    global.fetch = jest
      .fn()
      .mockImplementation(async () => page(1, 59, 'again'));
    const unfinished = await run();
    expect(unfinished.truncated).toBe(true);
    expect(unfinished.evidence[0].summary).toContain('incomplete');
  });

  it('executes CloudWatch alarm jobs with signed read-only Query API calls', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => `
        <DescribeAlarmsResponse>
          <DescribeAlarmsResult>
            <MetricAlarms>
              <member>
                <AlarmName>checkout-latency</AlarmName>
                <AlarmArn>arn:aws:cloudwatch:us-east-1:123:alarm:checkout-latency</AlarmArn>
                <StateValue>ALARM</StateValue>
                <StateUpdatedTimestamp>2026-06-22T09:59:00.000Z</StateUpdatedTimestamp>
                <Namespace>AWS/ApplicationELB</Namespace>
                <MetricName>TargetResponseTime</MetricName>
                <StateReason>threshold breached</StateReason>
              </member>
            </MetricAlarms>
          </DescribeAlarmsResult>
        </DescribeAlarmsResponse>`,
    });

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: {
        credentialType: 'api_key',
        value: {
          apiKey: 'AKIA_TEST',
          secret: 'cloudwatch_secret',
          sessionToken: 'sts_token',
          region: 'us-east-1',
        },
      },
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'aws_cloudwatch',
        endpointUrl: 'https://monitoring.us-east-1.amazonaws.com',
        query: 'prefix:checkout state:ALARM',
      },
    });

    expect(result.evidence[0]).toMatchObject({
      title: 'CloudWatch alarm: checkout-latency',
      evidenceType: 'metric',
      summary: expect.stringContaining('ALARM'),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://monitoring.us-east-1.amazonaws.com',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          Authorization: expect.stringContaining('AWS4-HMAC-SHA256'),
          'X-Amz-Security-Token': 'sts_token',
        }),
        body: expect.stringContaining('Action=DescribeAlarms'),
      }),
    );
  });

  describe('results capped at the row limit', () => {
    const range = (n: number) => Array.from({ length: n }, (_, i) => i);
    // Each server holds `total` matches and honours the page size it is asked for, as the vendor APIs do.
    const servers: Array<
      [
        string,
        { type: string; pageParam: string; cap: number; endpoint?: string },
        (rows: number[]) => unknown,
      ]
    > = [
      [
        'GitHub',
        { type: 'github', pageParam: 'per_page', cap: 20 },
        (rows) => ({ items: rows.map((i) => ({ sha: `sha${i}` })) }),
      ],
      [
        'Grafana',
        { type: 'grafana', pageParam: 'limit', cap: 50 },
        (rows) => rows.map((i) => ({ title: `d${i}` })),
      ],
      [
        'Kubernetes',
        { type: 'kubernetes', pageParam: 'limit', cap: 50 },
        (rows) => ({
          items: rows.map((i) => ({ metadata: { name: `p${i}` } })),
        }),
      ],
      [
        'Sentry',
        { type: 'sentry', pageParam: 'limit', cap: 50 },
        (rows) => rows.map((i) => ({ id: `${i}`, title: `issue ${i}` })),
      ],
      [
        'Loki',
        { type: 'loki', pageParam: 'limit', cap: 100 },
        (rows) => ({
          data: {
            resultType: 'streams',
            result: [
              {
                stream: { app: 'a' },
                values: rows.map((i) => [
                  `${1782122280000000000 - i}`,
                  `l${i}`,
                ]),
              },
            ],
          },
        }),
      ],
      [
        'Elasticsearch',
        { type: 'elasticsearch', pageParam: 'size', cap: 100 },
        (rows) => ({
          hits: {
            hits: rows.map((i) => ({
              _id: `${i}`,
              _source: { message: `m${i}` },
            })),
          },
        }),
      ],
      [
        'Tempo',
        { type: 'tempo', pageParam: 'limit', cap: 100 },
        (rows) => ({ traces: rows.map((i) => ({ traceID: `t${i}` })) }),
      ],
      [
        'Jira',
        { type: 'jira', pageParam: 'maxResults', cap: 10 },
        (rows) => ({
          issues: rows.map((i) => ({ key: `OPS-${i}`, fields: {} })),
        }),
      ],
      [
        'Confluence',
        { type: 'confluence', pageParam: 'limit', cap: 10 },
        (rows) => ({ results: rows.map((i) => ({ title: `page ${i}` })) }),
      ],
    ];
    const search = async (
      { type, pageParam }: (typeof servers)[number][1],
      respond: (rows: number[]) => unknown,
      total: number,
      maxRows: number,
    ) => {
      global.fetch = jest.fn(async (url: string) => {
        const size = Number(new URL(url).searchParams.get(pageParam));
        expect(size).toBeGreaterThan(0);
        return new Response(
          JSON.stringify(respond(range(Math.min(total, size)))),
        );
      });
      return executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: type as 'github',
          endpointUrl: 'https://tool.internal',
          budget: { ...baseJob.jobSpec.budget, maxRows },
        },
      });
    };

    it.each(servers)(
      '%s says so when more rows match than it returns',
      async (_name, options, respond) => {
        const capped = await search(options, respond, 500, 5);
        expect(capped.evidence).toHaveLength(5);
        expect(capped.truncated).toBe(true);
        const complete = await search(options, respond, 5, 5);
        expect(complete.evidence).toHaveLength(5);
        expect(complete.truncated).toBe(false);
        const connectorCap = await search(options, respond, 500, 1000);
        expect(connectorCap.evidence).toHaveLength(options.cap);
        expect(connectorCap.truncated).toBe(true);
      },
    );

    it('honours the provider saying its own result is incomplete', async () => {
      const respondOnce = (body: unknown) => {
        global.fetch = jest.fn(async () => new Response(JSON.stringify(body)));
      };
      const run = (connectorType: 'github' | 'kubernetes') =>
        executePrivateAgentConnectorJob({
          ...baseJob,
          jobSpec: {
            ...baseJob.jobSpec,
            connectorType,
            endpointUrl: 'https://tool.internal',
          },
        });
      respondOnce({ incomplete_results: true, items: [] });
      expect((await run('github')).truncated).toBe(true);
      respondOnce({ metadata: { continue: 'next' }, items: [] });
      expect((await run('kubernetes')).truncated).toBe(true);
    });

    it('caps Loki metric series, which ignore the requested limit', async () => {
      const run = async (series: number) => {
        global.fetch = jest.fn(
          async () =>
            new Response(
              JSON.stringify({
                data: {
                  resultType: 'matrix',
                  result: range(series).map((i) => ({
                    metric: { app: `api-${i}` },
                    values: range(20).map((at) => [1782119000 + at, `${at}`]),
                  })),
                },
              }),
            ),
        );
        return executePrivateAgentConnectorJob({
          ...baseJob,
          jobSpec: {
            ...baseJob.jobSpec,
            connectorType: 'loki',
            endpointUrl: 'https://tool.internal',
          },
        });
      };
      const capped = await run(20);
      expect(capped.evidence).toHaveLength(5);
      expect(capped.truncated).toBe(true);
      const complete = await run(5);
      expect(complete.evidence).toHaveLength(5);
      expect(complete.truncated).toBe(false);
    });

    it.each([
      [
        'elasticsearch',
        { _shards: { total: 5, failed: 4 }, hits: { hits: [] } },
      ],
      ['elasticsearch', { timed_out: true, hits: { hits: [] } }],
      ['prometheus', { data: { result: [] }, warnings: ['sidecar is down'] }],
      [
        'loki',
        {
          data: { resultType: 'streams', result: [] },
          warnings: ['maximum series reached'],
        },
      ],
    ] as const)(
      'marks a partial %s answer as incomplete',
      async (connectorType, body) => {
        const run = async (payload: unknown) => {
          global.fetch = jest.fn(
            async () => new Response(JSON.stringify(payload)),
          );
          return executePrivateAgentConnectorJob({
            ...baseJob,
            jobSpec: {
              ...baseJob.jobSpec,
              connectorType,
              endpointUrl: 'https://tool.internal',
            },
          });
        };
        expect(await run(body)).toMatchObject({
          evidence: [],
          truncated: true,
        });
        const complete = {
          ...body,
          timed_out: false,
          _shards: { failed: 0 },
          warnings: [],
        };
        expect((await run(complete)).truncated).toBe(false);
      },
    );

    it('marks CloudWatch alarms truncated when more match', async () => {
      const run = async (count: number, nextToken = '') => {
        global.fetch = jest.fn(
          async () =>
            new Response(
              `<DescribeAlarmsResponse><DescribeAlarmsResult><MetricAlarms>${range(
                count,
              )
                .map((i) => `<member><AlarmName>a${i}</AlarmName></member>`)
                .join(
                  '',
                )}</MetricAlarms>${nextToken}</DescribeAlarmsResult></DescribeAlarmsResponse>`,
            ),
        );
        const result = await executePrivateAgentConnectorJob({
          ...baseJob,
          credential: {
            credentialType: 'api_key',
            value: { apiKey: 'AKIA_TEST', secret: 'cloudwatch_secret' },
          },
          jobSpec: {
            ...baseJob.jobSpec,
            connectorType: 'aws_cloudwatch',
            endpointUrl: 'https://monitoring.us-east-1.amazonaws.com',
            query: '*',
          },
        });
        expect((global.fetch as jest.Mock).mock.calls[0][1].body).toContain(
          'MaxRecords=6',
        );
        return result;
      };
      expect(await run(6)).toMatchObject({ truncated: true });
      expect((await run(6)).evidence).toHaveLength(5);
      expect((await run(5)).truncated).toBe(false);
      expect((await run(5, '<NextToken>n</NextToken>')).truncated).toBe(true);
    });
  });

  it('blocks localhost connector endpoints in private-agent mode', async () => {
    await expect(
      executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: { ...baseJob.jobSpec, endpointUrl: 'http://localhost:9090' },
      }),
    ).rejects.toThrow('cannot target localhost');
  });

  it('blocks loopback IPs and URL-embedded credentials in private-agent mode', async () => {
    await expect(
      executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: { ...baseJob.jobSpec, endpointUrl: 'http://127.0.0.2:9090' },
      }),
    ).rejects.toThrow('cannot target localhost');

    await expect(
      executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          endpointUrl: 'https://user:secret@prometheus.internal',
        },
      }),
    ).rejects.toThrow('cannot include credentials');

    await expect(
      executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          endpointUrl: 'http://[::ffff:127.0.0.1]:9090',
        },
      }),
    ).rejects.toThrow('cannot target localhost');
  });

  const runWith = async (
    jobSpec: Record<string, unknown>,
    body: string,
    credential: Record<string, string> = { secret: 'token' },
  ) => {
    global.fetch = jest.fn(async () => new Response(body));
    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      credential: { credentialType: 'api_key', value: credential },
      jobSpec: {
        ...baseJob.jobSpec,
        endpointUrl: 'https://tool.internal',
        ...jobSpec,
      },
    });
    const url = new URL((global.fetch as jest.Mock).mock.calls[0][0] as string);
    return { result, sent: url.searchParams };
  };

  it('sends Datadog tags and sources separately', async () => {
    const { sent } = await runWith(
      {
        connectorType: 'datadog',
        query: 'source:alert service:checkout env:prod',
      },
      '{"events":[]}',
      { apiKey: 'k', applicationKey: 'a' },
    );
    expect(sent.get('tags')).toBe('service:checkout,env:prod');
    expect(sent.get('sources')).toBe('alert');
  });

  it('asks Elasticsearch for the newest matches', async () => {
    const { sent } = await runWith(
      {
        connectorType: 'elasticsearch',
        query: 'level:error',
        filters: { timestampField: 'event.created' },
      },
      '{"hits":{"hits":[]}}',
    );
    expect(JSON.parse(sent.get('source') as string)).toEqual({
      sort: [{ 'event.created': { order: 'desc', unmapped_type: 'date' } }],
    });
    expect(sent.get('source_content_type')).toBe('application/json');
  });

  it('says that a Sentry count covers the whole life of the issue', async () => {
    const { result } = await runWith(
      { connectorType: 'sentry', query: 'is:unresolved' },
      '[{"id":"1","title":"Timeout","count":"42"}]',
    );
    expect(result.evidence[0].summary).toBe('42 event(s) since first seen');
  });

  it.each([
    [{ 'x-ratelimit-remaining': '0' }, 'rate limit reached (HTTP 403)'],
    [{ 'retry-after': '60' }, 'rate limit reached (HTTP 403)'],
    [{ 'x-ratelimit-remaining': '42' }, 'credentials rejected with HTTP 403'],
  ])(
    'tells a GitHub rate limit, also sent as 403, from a refused token (%j)',
    async (headers, message) => {
      global.fetch = jest.fn(
        async () =>
          new Response('{}', {
            status: 403,
            headers: headers as Record<string, string>,
          }),
      );
      await expect(
        executePrivateAgentConnectorJob({
          ...baseJob,
          jobSpec: {
            ...baseJob.jobSpec,
            connectorType: 'github',
            endpointUrl: 'https://tool.internal',
          },
        }),
      ).rejects.toThrow(message);
    },
  );

  it('says when the endpoint answers with a web page instead of data', async () => {
    await expect(
      runWith({ connectorType: 'prometheus' }, '<html>Sign in</html>'),
    ).rejects.toThrow(
      'connector did not answer with JSON; check the endpoint URL',
    );
  });

  it.each([
    ['github', 'repo:acme/checkout'],
    ['sentry', 'is:unresolved'],
    ['datadog', '*'],
    ['jira', 'checkout'],
    ['confluence', 'checkout'],
  ] as const)(
    'does not read a gateway denial from %s as nothing found',
    async (connectorType, query) => {
      global.fetch = jest.fn(async () =>
        Response.json({ error: 'Access denied' }),
      );
      await expect(
        executePrivateAgentConnectorJob({
          ...baseJob,
          credential: {
            credentialType: 'api_key',
            value: { secret: 's', apiKey: 'a', applicationKey: 'b' },
          },
          jobSpec: {
            ...baseJob.jobSpec,
            connectorType,
            endpointUrl: 'https://source.internal',
            query,
          },
        }),
      ).rejects.toThrow('Check the URL and access');
    },
  );

  it('keeps sending a finished result while the app restarts', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      const fetchMock = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { result: [] } }),
      });
      for (const status of [502, 503, 500])
        fetchMock.mockResolvedValueOnce({ ok: false, status });
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      global.fetch = fetchMock;
      const processing = processLeasedJob(
        {
          apiUrl: 'https://app.supercheck.io',
          agentId: baseJob.id,
          token: 'scpac_runtime_1234567890',
          tokenSource: 'env',
          credentialFile: null,
          agentVersion: '1.3.6',
          retryIntervalMs: 5_000,
          leaseWaitMs: 25_000,
          heartbeatIntervalMs: 30_000,
        },
        { job: baseJob, leaseToken: 'lease-token' },
      );
      let settled = false;
      const done = expect(processing).resolves.toBeUndefined();
      void processing.finally(() => (settled = true));
      for (let second = 0; second < 40 && !settled; second += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        await jest.advanceTimersByTimeAsync(1_000);
      }
      await done;
      const sent = fetchMock.mock.calls
        .slice(1)
        .map(([, options]) => options.body as string);
      expect(sent).toHaveLength(5);
      expect(new Set(sent).size).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives up on a result once the lease can no longer accept it', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
    try {
      // The app accepts the connection but never answers.
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: { result: [] } }),
        })
        .mockImplementation(
          (_url: string, { signal }: RequestInit) =>
            new Promise((_, reject) =>
              signal!.addEventListener('abort', () =>
                reject(new Error('timed out')),
              ),
            ),
        );
      const startedAt = Date.now();
      let took = 0;
      const processing = processLeasedJob(
        {
          apiUrl: 'https://app.supercheck.io',
          agentId: baseJob.id,
          token: 'scpac_runtime_1234567890',
          tokenSource: 'env',
          credentialFile: null,
          agentVersion: '1.3.6',
          retryIntervalMs: 5_000,
          leaseWaitMs: 25_000,
          heartbeatIntervalMs: 30_000,
        },
        { job: baseJob, leaseToken: 'lease-token' },
      )
        .catch(() => undefined)
        .finally(() => (took = Date.now() - startedAt));
      for (let second = 0; second < 240 && !took; second += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        await jest.advanceTimersByTimeAsync(1_000);
      }
      await processing;
      expect(took).toBeGreaterThan(30_000);
      expect(took).toBeLessThanOrEqual(46_000);
    } finally {
      timeout.mockRestore();
      jest.useRealTimers();
    }
  });

  it('stays connected through a short control-plane hiccup', () => {
    expect(heartbeatState(0)).toEqual({ status: 'connected' });
    expect(heartbeatState(2, 'HTTP 502')).toEqual({ status: 'connected' });
    expect(heartbeatState(3, 'HTTP 502')).toEqual({
      status: 'unhealthy',
      errorCode: 'HTTP 502',
    });
  });

  it('reports a failed connector job without failing the agent loop', async () => {
    const warnSpy = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000001',
      token: 'scpac_runtime_1234567890',
      tokenSource: 'env',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ message: 'Forbidden' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      });

    await expect(
      processLeasedJob(config, { job: baseJob, leaseToken: 'lease-token' }),
    ).resolves.toBeUndefined();

    expect(global.fetch).toHaveBeenLastCalledWith(
      'https://app.supercheck.io/api/private-agents/jobs/result',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"status":"failed"'),
      }),
    );
    warnSpy.mockRestore();
  });

  it.each(['lost response', 'rejected lease'])(
    'never changes a completed result to failed after a %s',
    async (scenario) => {
      const config: PrivateAgentConfig = {
        apiUrl: 'https://app.supercheck.io',
        agentId: baseJob.id,
        token: 'scpac_runtime_1234567890',
        tokenSource: 'env',
        credentialFile: null,
        agentVersion: '1.3.6',
        retryIntervalMs: 5_000,
        leaseWaitMs: 25_000,
        heartbeatIntervalMs: 30_000,
      };
      const fetchMock = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { result: [] } }),
      });
      if (scenario === 'lost response') {
        fetchMock.mockRejectedValueOnce(new TypeError('connection lost'));
        fetchMock.mockResolvedValueOnce({
          ok: true,
          json: async () => ({ ok: true, alreadyAccepted: true }),
        });
      } else {
        fetchMock.mockResolvedValueOnce({ ok: false, status: 409 });
      }
      global.fetch = fetchMock;
      const processing = processLeasedJob(config, {
        job: baseJob,
        leaseToken: 'lease-token',
      });
      if (scenario === 'lost response') {
        await expect(processing).resolves.toBeUndefined();
        expect(fetchMock.mock.calls[1][1].body).toBe(
          fetchMock.mock.calls[2][1].body,
        );
      } else {
        await expect(processing).rejects.toThrow('HTTP 409');
        expect(fetchMock).toHaveBeenCalledTimes(2);
      }
      for (const [, options] of fetchMock.mock.calls.slice(1)) {
        expect(JSON.parse(options.body).status).toBe('completed');
      }
    },
  );

  it('resubmits a minimal failed result when the server rejects a result as too large', async () => {
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: baseJob.id,
      token: 'scpac_runtime_1234567890',
      tokenSource: 'env',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { result: [] } }),
      })
      .mockResolvedValueOnce({ ok: false, status: 413 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    global.fetch = fetchMock;

    await expect(
      processLeasedJob(config, { job: baseJob, leaseToken: 'lease-token' }),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      jobId: baseJob.id,
      leaseToken: 'lease-token',
      status: 'failed',
      evidence: [],
      truncated: false,
      errorCode: 'result_too_large',
    });
  });

  it('redacts the job credential from a provider error before reporting it', async () => {
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: baseJob.id,
      token: 'scpac_runtime_1234567890',
      tokenSource: 'env',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };
    const secret = 'opaque-credential-value';
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [{ type: 'ERROR', text: `bad search for ${secret}` }],
          }),
        ),
      )
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    global.fetch = fetchMock;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await processLeasedJob(config, {
      job: {
        ...baseJob,
        credential: { credentialType: 'api_key', value: { secret } },
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: 'splunk' as const,
          endpointUrl: 'https://splunk.internal:8089',
          query: 'index=main error',
        },
      },
      leaseToken: 'lease-token',
    });

    const posted = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(posted).toMatchObject({
      status: 'failed',
      errorCode: 'Splunk rejected the search: bad search for [REDACTED]',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    warn.mockRestore();
  });

  it.each([
    [
      'ECONNREFUSED',
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:9090'), {
          code: 'ECONNREFUSED',
        }),
      }),
    ],
    [
      'ENOTFOUND',
      Object.assign(new Error('getaddrinfo ENOTFOUND prom.corp.internal'), {
        code: 'ENOTFOUND',
      }),
    ],
    [
      null,
      Object.assign(new Error('ENOENT: no such file, open /var/run/ca.crt'), {
        code: 'ENOENT',
      }),
    ],
  ])('says why the endpoint failed (%s)', async (code, error) => {
    const config = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000003',
      token: 'runtime-secret',
      tokenSource: 'env' as const,
      registrationToken: null,
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    global.fetch = fetchMock;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await processLeasedJob(config, { job: baseJob, leaseToken: 'lease-token' });

    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
      status: 'failed',
      errorCode: code
        ? `Connection to the endpoint failed (${code})`
        : error.message,
    });
    warn.mockRestore();
  });

  it('exits on 401s only after 3 in a row spanning 60 seconds, and resets otherwise', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401 });
    const config = {
      apiUrl: 'https://app.supercheck.io',
      agentId: baseJob.id,
      token: 'scpac_runtime_1234567890',
      tokenSource: 'env',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    } as PrivateAgentConfig;
    const unauthorized = await leaseJob(config).catch(
      (error: unknown) => error,
    );
    let state = trackAuthFailure({ count: 0, firstAt: null }, unauthorized, 0);
    state = trackAuthFailure(state, unauthorized, 10_000);
    state = trackAuthFailure(state, unauthorized, 20_000);
    expect(state.count).toBe(3);
    expect(state.exit).toBe(false);
    expect(trackAuthFailure(state, unauthorized, 60_000).exit).toBe(true);
    expect(trackAuthFailure(state, new Error('network down'), 70_000)).toEqual({
      count: 0,
      firstAt: null,
      exit: false,
    });
  });

  it('exchanges registration tokens for runtime credentials', async () => {
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000001',
      token: 'scpa_registration',
      tokenSource: 'env',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        token: 'scpac_runtime_1234567890',
        keyId: 'pa_123',
        agent: {
          id: config.agentId,
          status: 'connected',
          registeredAt: '2026-06-22T10:00:00.000Z',
        },
      }),
    });

    const exchanged = await exchangeRegistrationToken(config);

    expect(exchanged.token).toBe('scpac_runtime_1234567890');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://app.supercheck.io/api/private-agents/registration/exchange',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer scpa_registration',
        }),
      }),
    );
  });

  it('keeps existing bearer tokens when registration exchange returns unauthorized', async () => {
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000001',
      token: 'scpa_existing_runtime',
      tokenSource: 'env',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Unauthorized' }),
    });

    await expect(exchangeRegistrationToken(config)).resolves.toBe(config);
  });

  it('uses a fresh registration token when a file runtime credential is present', async () => {
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000001',
      token: 'scpac_old_runtime_1234567890',
      tokenSource: 'file',
      registrationToken: 'scpa_fresh_registration',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        token: 'scpac_new_runtime_1234567890',
        keyId: 'pa_456',
        agent: {
          id: config.agentId,
          status: 'connected',
          registeredAt: '2026-06-22T10:00:00.000Z',
        },
      }),
    });

    const exchanged = await exchangeRegistrationToken(config);

    expect(exchanged.token).toBe('scpac_new_runtime_1234567890');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://app.supercheck.io/api/private-agents/registration/exchange',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer scpa_fresh_registration',
        }),
      }),
    );
  });

  it('does not re-exchange existing file runtime credentials without a fresh registration token', async () => {
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000001',
      token: 'scpac_existing_runtime_1234567890',
      tokenSource: 'file',
      credentialFile: null,
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };

    global.fetch = jest.fn();

    await expect(exchangeRegistrationToken(config)).resolves.toBe(config);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('refuses to spend the registration token when the credential file cannot be written', async () => {
    // A regular file as the parent directory fails for every user, root included.
    const dir = mkdtempSync(join(tmpdir(), 'pa-cred-'));
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, '');
    const config: PrivateAgentConfig = {
      apiUrl: 'https://app.supercheck.io',
      agentId: '018f0000-0000-7000-8000-000000000001',
      token: 'scpa_registration',
      tokenSource: 'env',
      credentialFile: join(blocker, 'private-agent-token'),
      agentVersion: '1.3.6',
      retryIntervalMs: 5_000,
      leaseWaitMs: 25_000,
      heartbeatIntervalMs: 30_000,
    };
    global.fetch = jest.fn();

    try {
      await expect(exchangeRegistrationToken(config)).rejects.toThrow(
        /is not writable/,
      );
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('private agent observability connectors', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('executes Splunk jobs through the shared provider module', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ result: { _raw: 'ERROR down', index: 'main' } }),
          { status: 200 },
        ),
      );

    const result = await executePrivateAgentConnectorJob({
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'splunk' as const,
        endpointUrl: 'https://splunk.internal:8089',
        query: 'index=main error',
      },
    });

    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(String(url)).toBe(
      'https://splunk.internal:8089/services/search/jobs/export',
    );
    expect(init.headers.Authorization).toBe('Bearer token');
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0].evidenceType).toBe('log');
  });

  it('rejects write verbs without calling the network', async () => {
    global.fetch = jest.fn();
    await expect(
      executePrivateAgentConnectorJob({
        ...baseJob,
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType: 'splunk' as const,
          endpointUrl: 'https://splunk.internal:8089',
          query: 'index=main | outputlookup x',
        },
      }),
    ).rejects.toThrow(/not allowed/);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('assertSecureApiUrl', () => {
  it.each([
    'https://app.supercheck.io',
    'http://localhost:3000',
    'http://app:3000',
    'http://10.0.0.5:3000',
    'http://[::1]:3000',
    'http://[fd00::5]:3000',
    'http://app.default.svc.cluster.local:3000',
    'http://supercheck.internal',
    'http://100.64.1.2:3000',
    'http://169.254.10.1',
  ])('allows %s', (url) => {
    expect(() => assertSecureApiUrl(url)).not.toThrow();
  });

  it.each([
    'http://app.supercheck.io',
    'http://8.8.8.8',
    'http://10.evil.com',
    'http://127.0.0.1.evil.com',
    'http://192.168.1.1.attacker.io',
    'http://[2001:4860:4860::8888]:3000',
    'http://[::ffff:8.8.8.8]',
    'ftp://app',
  ])('rejects %s', (url) => {
    expect(() => assertSecureApiUrl(url)).toThrow('must use https://');
  });

  it('rejects oversized Jira responses and reads small ones', async () => {
    const jiraJob = {
      ...baseJob,
      jobSpec: {
        ...baseJob.jobSpec,
        connectorType: 'jira' as const,
        endpointUrl: 'https://jira.internal',
        query: 'checkout',
      },
    };
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ issues: [], pad: 'x'.repeat(3 * 1024 * 1024) }),
        {
          status: 200,
        },
      ),
    );
    await expect(executePrivateAgentConnectorJob(jiraJob)).rejects.toThrow(
      'too large',
    );
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          issues: [{ key: 'OPS-1', fields: { summary: 'Disk' } }],
        }),
        { status: 200 },
      ),
    );
    const result = await executePrivateAgentConnectorJob(jiraJob);
    expect(result.evidence[0].title).toContain('OPS-1');
  });
});

describe('unsupported connector types', () => {
  const originalFetch = global.fetch;
  const config: PrivateAgentConfig = {
    apiUrl: 'https://app.supercheck.io',
    agentId: '018f0000-0000-7000-8000-000000000001',
    token: 'scpac_runtime_1234567890',
    tokenSource: 'env',
    credentialFile: null,
    agentVersion: '1.3.6',
    retryIntervalMs: 5_000,
    leaseWaitMs: 25_000,
    heartbeatIntervalMs: 30_000,
  };
  const jobId = '018f0000-0000-7000-8000-0000000000aa';
  const lease = (connectorType: string) => ({
    job: { id: jobId, jobSpec: { connectorType } },
    leaseToken: 'lease-token',
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('flags leased jobs this agent cannot run', () => {
    expect(unrunnableLeasedJob(lease('servicenow'))).toEqual({
      jobId,
      leaseToken: 'lease-token',
      errorCode: 'unsupported_connector_type',
    });
    expect(
      unrunnableLeasedJob(lease(SUPPORTED_SRE_CONNECTOR_TYPES[0])),
    ).toEqual({
      jobId,
      leaseToken: 'lease-token',
      errorCode: 'invalid_job_spec',
    });
    expect(unrunnableLeasedJob({ job: null })).toBeNull();
    expect(
      unrunnableLeasedJob({ job: { id: 'not-a-uuid' }, leaseToken: 'x' }),
    ).toBeNull();
  });

  it('accepts a saved query longer than a typed one', async () => {
    const leaseQuery = (length: number) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          job: {
            ...baseJob,
            id: jobId,
            jobSpec: { ...baseJob.jobSpec, query: 'x'.repeat(length) },
          },
          leaseToken: 'lease-token',
        }),
      });
      return leaseJob(config);
    };
    await expect(leaseQuery(5000)).resolves.toMatchObject({
      job: { id: jobId },
    });
    await expect(leaseQuery(5001)).resolves.toBeNull();
  });

  it('keeps the agent loop running when the failure report itself fails', async () => {
    const warnSpy = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => lease('servicenow'),
      })
      .mockRejectedValueOnce(new Error('network down'));
    await expect(leaseJob(config)).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('fails an unknown-type job instead of throwing, so it is not leased again', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => lease('servicenow'),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });

    await expect(leaseJob(config)).resolves.toBeNull();

    const [url, init] = (global.fetch as jest.Mock).mock.calls[1];
    expect(url).toBe(
      'https://app.supercheck.io/api/private-agents/jobs/result',
    );
    expect(JSON.parse(init.body)).toMatchObject({
      jobId,
      leaseToken: 'lease-token',
      status: 'failed',
      errorCode: 'unsupported_connector_type',
    });
  });
});

describe('a 200 reply from something other than the provider', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each([
    'prometheus',
    'grafana',
    'elasticsearch',
    'tempo',
    'loki',
    'kubernetes',
    'aws_cloudwatch',
  ] as const)('fails the %s job', async (connectorType) => {
    global.fetch = jest.fn(
      async () => new Response('{"error":"Access denied"}'),
    );
    await expect(
      executePrivateAgentConnectorJob({
        ...baseJob,
        credential: {
          credentialType: 'api_key',
          value: { secret: 's', apiKey: 'a' },
        },
        jobSpec: {
          ...baseJob.jobSpec,
          connectorType,
          endpointUrl: 'https://tool.internal',
          query: '*',
        },
      }),
    ).rejects.toThrow('Check the URL and access');
  });
});
