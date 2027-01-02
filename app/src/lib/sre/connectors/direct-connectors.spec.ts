jest.mock("./pinned-fetch", () => ({
  fetchConnectorEndpoint: (...args: Parameters<typeof fetch>) =>
    global.fetch(...args),
}));

import { createDirectConnector, prometheusSeriesSummary } from "./direct-connectors";
import { sanitizeConnectorEvidence } from "./output-sanitizer";
import { ConnectorQueryRejectedError } from "./providers/provider-query-guards";
import {
  type ConnectorDefinition,
  type ConnectorSearchParams,
} from "./connector-base";

const baseDefinition: ConnectorDefinition = {
  id: "connector_1",
  type: "github",
  riskLevel: "low",
  permissionLevel: "read",
  sideEffectLevel: "none",
  surfaces: ["code"],
  evidenceTypes: ["deployment"],
  requires: ["credentials"],
  status: "valid",
  scopedServiceIds: ["service_1"],
  defaultTimeWindowMinutes: 60,
  outputLimits: { maxRows: 10, maxBytes: 10_000, maxSeconds: 5 },
};

const params: ConnectorSearchParams = {
  query: "repo:acme/checkout deploy",
  serviceId: "service_1",
  timeWindow: {
    start: new Date("2026-06-21T10:00:00.000Z"),
    end: new Date("2026-06-21T11:00:00.000Z"),
  },
  budget: { maxRows: 5, maxBytes: 10_000, maxSeconds: 5, maxCost: 0 },
};

describe("direct connectors", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("normalizes GitHub commit search results into cited evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            sha: "abcdef1234567890",
            html_url: "https://github.com/acme/checkout/commit/abcdef",
            repository: { full_name: "acme/checkout" },
            commit: {
              message: "Deploy checkout service\n\nRelease notes",
              author: { name: "SRE Bot", date: "2026-06-21T10:30:00.000Z" },
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "github",
      credential: { secret: "token" },
    });
    const evidence = await connector.search(params);

    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      source: "github",
      title: "Deploy checkout service",
      sourceUri: "https://github.com/acme/checkout/commit/abcdef",
      evidenceType: "deployment",
    });
    expect(evidence[0].citation.resultHash).toHaveLength(64);
    expect(evidence[0].citation.query).toContain(
      "committer-date:2026-06-21T10:00:00.000Z..2026-06-21T11:00:00.000Z",
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("https://api.github.com/search/commits"),
      expect.objectContaining({
        method: "GET",
        cache: "no-store",
        redirect: "error",
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("committer-date%3A2026-06-21T10%3A00%3A00.000Z"),
      expect.anything(),
    );
  });

  it("excludes GitHub commits outside the requested incident window", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            sha: "old-commit",
            commit: {
              message: "Old deploy",
              committer: { date: "2026-06-21T09:59:59.000Z" },
            },
          },
          {
            sha: "current-commit",
            commit: {
              message: "Current deploy",
              committer: { date: "2026-06-21T10:30:00.000Z" },
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "github",
      credential: { secret: "token" },
    });
    const evidence = await connector.search(params);

    expect(evidence).toHaveLength(1);
    expect(evidence[0].title).toBe("Current deploy");
  });

  it("tests a Prometheus connector with a query, which compatible backends without status pages answer", async () => {
    // Only the range query that reads use is allowed; every other path answers 404.
    global.fetch = jest.fn(async (input: string) => {
      const url = new URL(input);
      const ok = url.pathname === "/prometheus/api/v1/query_range" && url.searchParams.get("query") === "vector(1)" && url.searchParams.get("start") === url.searchParams.get("end");
      return { ok, status: ok ? 200 : 404, json: async () => ({ status: "success" }) };
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "prometheus",
      endpointUrl: "https://mimir.example.com/prometheus",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
    });

    await expect(connector.validate()).resolves.toMatchObject({ status: "valid" });
  });

  it("normalizes Prometheus query_range results into metric evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              metric: { __name__: "up", job: "checkout" },
              values: [[1782036000, "1"], [1782036060, "3"], [1782036120, "2"]],
            },
          ],
        },
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "prometheus",
      endpointUrl: "https://prometheus.example.com",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
    });
    const evidence = await connector.search({ ...params, query: "up" });

    expect(evidence[0]).toMatchObject({
      source: "prometheus",
      title: "Prometheus metric: up",
      evidenceType: "metric",
      summary: expect.stringMatching(/^3 samples returned for up; last=2 min=1 max=3 avg=2 \[labels: job=checkout\]$/),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/query_range"),
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
  });

  it("keeps availability-sized precision and survives malformed Prometheus series", () => {
    expect(prometheusSeriesSummary("up", {}, [[1, "0.99996"]])).toContain("last=0.99996");
    const odd = (values: unknown) => prometheusSeriesSummary("up", undefined, values as Array<[number, string]>);
    expect(odd("not-an-array")).toBe("0 samples returned for up");
    expect(odd([null, [2, "5"]])).toBe("2 samples returned for up (1 non-finite); last=5 min=5 max=5 avg=5");
  });

  it("keeps small values, reports non-finite samples and handles empty series in Prometheus summaries", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            { metric: { __name__: "ratio" }, values: [[1, "0.0004"], [2, "+Inf"], [3, "NaN"]] },
            { metric: { __name__: "empty" }, values: [] },
            { metric: { dsn: "postgres://svc:supersecretpassword1234567890@db.internal:5432/app" }, values: [[1, "1"]] },
          ],
        },
      }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "prometheus",
      endpointUrl: "https://prometheus.example.com",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
    });
    const evidence = await connector.search({ ...params, query: "ratio" });
    expect(evidence[0]?.summary).toBe("3 samples returned for ratio (2 non-finite); last=undefined (non-finite) min=0.0004 max=0.0004 avg=0.0004");
    expect(evidence[1]?.summary).toBe("0 samples returned for ratio");
    expect(evidence[2]?.summary).not.toContain("supersecret");
  });

  it("normalizes Grafana dashboard search results into document evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        {
          title: "Checkout Overview",
          url: "/d/abc/checkout",
          type: "dash-db",
          tags: ["checkout"],
        },
      ],
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "grafana",
      endpointUrl: "https://grafana.example.com",
      surfaces: ["metrics"],
      evidenceTypes: ["document"],
      credential: { secret: "token" },
    });
    const evidence = await connector.search({ ...params, query: "checkout" });

    expect(evidence[0]).toMatchObject({
      source: "grafana",
      title: "Checkout Overview",
      sourceUri: "https://grafana.example.com/d/abc/checkout",
      evidenceType: "document",
    });
  });

  it("validates Grafana credentials with an authenticated search endpoint", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ message: "Unauthorized" }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "grafana",
      endpointUrl: "https://grafana.example.com",
      surfaces: ["metrics"],
      evidenceTypes: ["document"],
      credential: { secret: "fake-token" },
    });

    const result = await connector.validate();

    expect(result.status).toBe("invalid_credentials");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/search?limit=1"),
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer fake-token",
        }),
      }),
    );
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/health"),
      expect.anything(),
    );
  });

  it("normalizes Kubernetes pods into topology evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            metadata: {
              name: "checkout-api-7d9c",
              namespace: "payments",
              uid: "pod-1",
              labels: { app: "checkout" },
            },
            spec: { nodeName: "node-a", serviceAccountName: "checkout" },
            status: {
              phase: "Running",
              startTime: "2026-06-21T10:10:00.000Z",
              containerStatuses: [
                { name: "app", ready: true, restartCount: 1 },
              ],
            },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "kubernetes",
      endpointUrl: "https://kubernetes.example.com",
      surfaces: ["infra"],
      evidenceTypes: ["topology"],
      credential: { secret: "token" },
    });
    const evidence = await connector.search({
      ...params,
      query: "app=checkout",
      filters: { namespace: "payments" },
    });

    expect(evidence[0]).toMatchObject({
      source: "kubernetes",
      title: "Kubernetes pod: payments/checkout-api-7d9c",
      sourceUri:
        "https://kubernetes.example.com/api/v1/namespaces/payments/pods/checkout-api-7d9c",
      evidenceType: "topology",
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/namespaces/payments/pods"),
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
  });

  it("rejects cluster-wide Kubernetes searches without a namespace", async () => {
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "kubernetes",
      endpointUrl: "https://kubernetes.example.com",
      surfaces: ["infra"],
      evidenceTypes: ["topology"],
      credential: { secret: "token" },
    });

    await expect(connector.search(params)).rejects.toThrow(
      "require an explicit namespace",
    );
  });

  it("rejects malformed Kubernetes label selectors before calling the API", async () => {
    global.fetch = jest.fn();
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "kubernetes",
      endpointUrl: "https://kubernetes.example.com",
      surfaces: ["infra"],
      evidenceTypes: ["topology"],
      credential: { secret: "token" },
    });

    await expect(
      connector.search({
        ...params,
        query: "{metadata.name=checkout status.phase=Running}",
        filters: { namespace: "payments" },
      }),
    ).rejects.toThrow("valid label selector");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("asks Sentry only for issues seen in the time window", async () => {
    const query = async (startMinutesAgo: number, endMinutesAgo: number) => {
      const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => [] });
      global.fetch = fetchMock as unknown as typeof fetch;
      const now = Date.now();
      await createDirectConnector({ ...baseDefinition, type: "sentry", endpointUrl: "https://sentry.io/api/0/projects/acme/checkout", credential: { secret: "s" } }).search({
        ...params,
        query: "is:unresolved",
        timeWindow: { start: new Date(now - startMinutesAgo * 60_000 + 5_000), end: new Date(now - endMinutesAgo * 60_000) },
      });
      return new URL(fetchMock.mock.calls[0][0]).searchParams.get("query");
    };
    expect(await query(60, 0)).toBe("is:unresolved lastSeen:-60m");
    // An issue that began after the window is not part of it.
    expect(await query(600, 300)).toBe("is:unresolved lastSeen:-600m firstSeen:+300m");
  });

  it.each(["service:a OR service:b", "(service:a OR service:b)", "service:a AND NOT env:dev"])("refuses the Datadog filter %s, which the API would answer with nothing", async (query) => {
    global.fetch = jest.fn();
    const connector = createDirectConnector({ ...baseDefinition, type: "datadog", credential: { apiKey: "k", applicationKey: "a" } });
    const search = connector.search({ ...params, query });
    await expect(search).rejects.toThrow("Datadog rejected the query: OR and NOT are not supported");
    await expect(search).rejects.toMatchObject({ name: "ConnectorQueryRejectedError" });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("keeps a Datadog event whose date is out of range", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ events: [{ id: 1, title: "Deploy", date_happened: 1e15 }] }) }) as unknown as typeof fetch;
    const [event] = await createDirectConnector({ ...baseDefinition, type: "datadog", credential: { apiKey: "k", applicationKey: "a" } }).search(params);
    expect(event.metadata.timestamp).toEqual(params.timeWindow.end);
  });

  it.each([
    ["service:checkout env:prod", "service:checkout,env:prod", null],
    ["source:alert service:checkout", "service:checkout", "alert"],
    ['service:checkout,-env:dev AND team:"core"', "service:checkout,-env:dev,team:core", null],
    ["source:github source:alert", null, "github,alert"],
    ["*", null, null],
  ])("sends the Datadog filter %s as separate tags and sources", async (query, tags, sources) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ events: [] }) }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "datadog", credential: { apiKey: "k", applicationKey: "a" } });
    await connector.search({ ...params, query });
    const sent = new URL((global.fetch as jest.Mock).mock.calls[0][0]).searchParams;
    expect([sent.get("tags"), sent.get("sources")]).toEqual([tags, sources]);
  });

  it("keeps annotations out of Kubernetes evidence, since kubectl apply copies the manifest into one", async () => {
    const manifest = JSON.stringify({ spec: { containers: [{ env: [{ name: "GREETING", value: "hunter2-prod-pw" }] }] } });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ items: [{ metadata: { name: "pay-1", namespace: "prod", labels: { app: "pay" }, ownerReferences: [{ kind: "ReplicaSet", name: "pay" }], annotations: { "kubectl.kubernetes.io/last-applied-configuration": manifest }, managedFields: [{ manager: "kubectl" }] }, status: { phase: "Running" } }] }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "kubernetes", endpointUrl: "https://k8s.example.com" });
    const [pod] = await connector.search({ ...params, query: "*", filters: { namespace: "prod" } });
    expect(JSON.parse(pod.rawContent!).metadata).toEqual({ name: "pay-1", namespace: "prod", labels: { app: "pay" }, ownerReferences: [{ kind: "ReplicaSet", name: "pay" }] });
    expect(JSON.stringify(pod)).not.toContain("hunter2");
  });

  it("says when the endpoint answers with a web page instead of data", async () => {
    global.fetch = jest.fn().mockImplementation(async () => ({ ok: true, status: 200, json: async () => JSON.parse("<html>Sign in</html>") })) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "prometheus", endpointUrl: "https://prom.example.com" });
    await expect(connector.search({ ...params, query: "up" })).rejects.toThrow("the endpoint did not answer with JSON; check the endpoint URL");
  });

  it("finds PagerDuty incidents in either of two statuses", async () => {
    const incidents = [{ id: "P1", title: "Checkout slow", status: "triggered" }, { id: "P2", title: "Checkout down", status: "acknowledged" }, { id: "P3", title: "Search down", status: "triggered" }];
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ incidents }) }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "pagerduty", credential: { secret: "t" } });
    const search = async (query: string) => (await connector.search({ ...params, query })).map((item) => item.title);
    expect(await search("status:triggered status:acknowledged")).toEqual(incidents.map((incident) => incident.title));
    expect(await search("status:triggered status:acknowledged checkout")).toEqual(["Checkout slow", "Checkout down"]);
    for (const all of ["*", "status:triggered *", "service:*"]) expect(await search(all)).toHaveLength(3);
    expect(await search("* checkout")).toEqual(["Checkout slow", "Checkout down"]);
  });

  it("asks Elasticsearch for the newest matches, also where an index lacks the time field", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ hits: { hits: [] } }) }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "elasticsearch", endpointUrl: "https://es.example.com", credential: { secret: "s" } });
    for (const [filters, field] of [[{}, "@timestamp"], [{ timestampField: "event.created" }, "event.created"]] as const) {
      await connector.search({ ...params, query: "level:error", filters });
      const sent = new URL((global.fetch as jest.Mock).mock.lastCall[0]).searchParams;
      expect(JSON.parse(sent.get("source")!)).toEqual({ sort: [{ [field]: { order: "desc", unmapped_type: "date" } }] });
      expect(sent.get("source_content_type")).toBe("application/json");
      expect(sent.get("q")).toContain("(level:error) AND");
    }
  });

  it.each([
    ["elasticsearch", { _shards: { total: 5, successful: 1, failed: 4 }, hits: { hits: [] } }],
    ["elasticsearch", { timed_out: true, _shards: { failed: 0 }, hits: { hits: [] } }],
    ["prometheus", { status: "success", data: { result: [] }, warnings: ["store sidecar-2 is unavailable"] }],
    ["loki", { status: "success", data: { resultType: "streams", result: [] }, warnings: ["maximum series reached"] }],
  ] as const)("marks a partial %s answer as incomplete", async (type, body) => {
    const respond = (payload: unknown) => { global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => payload }) as unknown as typeof fetch; };
    const connector = createDirectConnector({ ...baseDefinition, type, endpointUrl: "https://source.example.com", credential: { secret: "s" } });
    respond(body);
    expect(await connector.search({ ...params, query: '{app="a"}' })).toEqual([]);
    expect(connector.lastSearchTruncated).toBe(true);
    respond({ ...body, timed_out: false, _shards: { failed: 0 }, warnings: [] });
    await connector.search({ ...params, query: '{app="a"}' });
    expect(connector.lastSearchTruncated).toBe(false);
  });

  it("normalizes Sentry issues into event evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        {
          id: "123",
          shortId: "CHECKOUT-1",
          title: "Checkout timeout",
          culprit: "checkout.views.pay",
          permalink: "https://sentry.example.com/issues/123",
          level: "error",
          status: "unresolved",
          count: "42",
          firstSeen: "2026-06-21T10:00:00.000Z",
          lastSeen: "2026-06-21T10:45:00.000Z",
        },
      ],
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "sentry",
      endpointUrl: "https://sentry.example.com/api/0/projects/acme/checkout",
      surfaces: ["logs"],
      evidenceTypes: ["event"],
      credential: { secret: "token" },
    });
    const evidence = await connector.search({
      ...params,
      query: "is:unresolved timeout",
    });

    expect(evidence[0]).toMatchObject({
      source: "sentry",
      title: "Sentry issue: Checkout timeout",
      sourceUri: "https://sentry.example.com/issues/123",
      // Sentry's count covers the whole life of the issue, not the incident window.
      summary: "CHECKOUT-1 · checkout.views.pay · unresolved · 42 event(s) since first seen",
      evidenceType: "event",
      metadata: expect.objectContaining({ severity: "error" }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/0/projects/acme/checkout/issues/"),
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
  });

  it("normalizes Datadog events into event evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        events: [
          {
            id: 42,
            title: "Checkout error spike",
            text: "Increased 5xx responses on checkout-api",
            date_happened: 1782038700,
            alert_type: "error",
            source: "monitor",
            host: "checkout-api-1",
            tags: ["service:checkout"],
            url: "https://app.datadoghq.com/event/event?id=42",
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "datadog",
      endpointUrl: "https://api.datadoghq.com",
      surfaces: ["metrics"],
      evidenceTypes: ["event"],
      credential: { apiKey: "api-key", applicationKey: "app-key" },
    });
    const evidence = await connector.search({
      ...params,
      query: "service:checkout",
    });

    expect(evidence[0]).toMatchObject({
      source: "datadog",
      title: "Datadog event: Checkout error spike",
      sourceUri: "https://app.datadoghq.com/event/event?id=42",
      evidenceType: "event",
      metadata: expect.objectContaining({ severity: "error" }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/events"),
      expect.objectContaining({
        method: "GET",
        cache: "no-store",
        headers: expect.objectContaining({
          "DD-API-KEY": "api-key",
          "DD-APPLICATION-KEY": "app-key",
        }),
      }),
    );
  });

  it("validates Datadog with an endpoint that needs both keys and names the site on 403", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 403, headers: new Headers() }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "datadog",
      endpointUrl: "https://api.datadoghq.com",
      surfaces: ["metrics"],
      evidenceTypes: ["event"],
      credential: { apiKey: "bad-api-key", applicationKey: "bad-app-key" },
    });

    const result = await connector.validate();

    expect(result.status).toBe("invalid_credentials");
    expect(result.message).toContain("api.datadoghq.eu");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/api\.datadoghq\.com\/api\/v1\/events\?start=\d+&end=\d+$/),
      expect.objectContaining({
        headers: expect.objectContaining({
          "DD-API-KEY": "bad-api-key",
          "DD-APPLICATION-KEY": "bad-app-key",
        }),
      }),
    );
  });

  it("explains a network failure by its cause code instead of 'fetch failed'", async () => {
    global.fetch = jest.fn().mockRejectedValue(
      Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }),
    ) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "datadog",
      endpointUrl: "https://api.datadoghq.com",
      surfaces: ["metrics"],
      evidenceTypes: ["event"],
      credential: { apiKey: "k", applicationKey: "a" },
    });
    const result = await connector.validate();
    expect(result.status).toBe("unreachable");
    expect(result.message).toContain("ECONNREFUSED");
    expect(result.message).not.toBe("fetch failed");
  });

  it.each([400, 422])("maps a backend HTTP %s to a retryable query rejection", async (status) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "prometheus",
      endpointUrl: "https://prometheus.example.com",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
    });
    const error = await connector.search({ ...params, query: "sum(" }).catch((e) => e);
    expect(error).toBeInstanceOf(ConnectorQueryRejectedError);
    expect(error.message).toContain(`HTTP ${status}`);
  });

  it("reports a 400 on a health check as a plain failure, not a query error", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400 }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "prometheus",
      endpointUrl: "https://prometheus.example.com",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
    });
    const result = await connector.validate();
    expect(result.status).toBe("unreachable");
    expect(result.message).toBe("request failed with HTTP 400");
  });

  it("maps a 404 to a path-not-found message", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "datadog",
      endpointUrl: "https://api.datadoghq.com",
      surfaces: ["metrics"],
      evidenceTypes: ["event"],
      credential: { apiKey: "k", applicationKey: "a" },
    });
    const result = await connector.validate();
    expect(result.status).toBe("unreachable");
    expect(result.message).toContain("path not found");
  });

  it("classifies missing Datadog keys as invalid credentials without probing the network", async () => {
    global.fetch = jest.fn() as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "datadog",
      endpointUrl: "https://api.datadoghq.com",
      surfaces: ["metrics"],
      evidenceTypes: ["event"],
      credential: { apiKey: "api-key" },
    });

    const result = await connector.validate();

    expect(result.status).toBe("invalid_credentials");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("normalizes Loki query_range results into log evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          result: [
            {
              stream: { service: "checkout", level: "error" },
              values: [
                [
                  "1782038700000000000",
                  "error checkout failed with upstream timeout",
                ],
              ],
            },
          ],
        },
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "loki",
      endpointUrl: "https://loki.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });
    const evidence = await connector.search({
      ...params,
      query: '{service="checkout"} |= "error"',
    });

    expect(evidence[0]).toMatchObject({
      source: "loki",
      title: "Loki log: error checkout failed with upstream timeout",
      evidenceType: "log",
      summary: "service=checkout, level=error",
      metadata: expect.objectContaining({
        severity: "error",
        tags: expect.arrayContaining([
          "loki",
          "service:checkout",
          "level:error",
        ]),
      }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/loki/api/v1/query_range"),
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
  });

  it("over-fetches Loki log lines but not statistics, and the sanitizer groups the burst", async () => {
    const burst = Array.from({ length: 60 }, (_, i): [string, string] => [
      String((1782038700 - i) * 1_000_000_000),
      `level=error msg="upstream timeout" trace_id=${(0xabc000000000 + i).toString(16)} duration=${20 + i}ms`,
    ]);
    const older: [string, string] = ["1782038000000000000", 'level=error msg="db pool exhausted"'];
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { result: [{ stream: { service: "checkout" }, values: [...burst, older] }] } }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "loki",
      endpointUrl: "https://loki.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });

    const evidence = await connector.search({ ...params, query: '{service="checkout"} |= "error"' });
    expect(global.fetch).toHaveBeenCalledWith(expect.stringMatching(/[?&]limit=100(&|$)/), expect.anything());
    expect(evidence).toHaveLength(61);
    const sanitized = sanitizeConnectorEvidence(evidence, params.budget);
    expect(sanitized.items.map((item) => item.rawContent)).toEqual([burst[0][1], older[1]]);
    expect(sanitized.items[0].summary).toMatch(/^×60 /);
    expect(sanitized.rawCount).toBe(61);

    await connector.search({ ...params, query: 'sum(count_over_time({service="checkout"}[5m]))' });
    expect(global.fetch).toHaveBeenLastCalledWith(expect.stringMatching(/[?&]limit=5(&|$)/), expect.anything());
  });

  it("summarizes each Loki statistics series once, so the row cap cannot hide a series or the newest part", async () => {
    const values = Array.from({ length: 50 }, (_, i) => [1782038000 + i * 60, i === 49 ? "40" : "1"]);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { resultType: "matrix", result: [{ metric: { route: "/" }, values }, { metric: { route: "/health" }, values: values.slice(0, 10) }] } }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "loki", endpointUrl: "https://loki.example.com", surfaces: ["logs"], evidenceTypes: ["log"] });
    const evidence = await connector.search({ ...params, query: 'sum by (route) (count_over_time({service="checkout"} [5m]))' });
    expect(evidence.map((item) => item.title)).toEqual(["Loki statistic: route=/", "Loki statistic: route=/health"]);
    expect(evidence[0].summary).toMatch(/^50 samples returned .*last=40 min=1 max=40 avg=1\.78/);
    expect(evidence[0]).toMatchObject({ evidenceType: "metric", metadata: { timestamp: new Date((1782038000 + 49 * 60) * 1000) } });
    expect(new Set(evidence.map((item) => item.id)).size).toBe(2);
    expect(connector.lastSearchTruncated).toBe(false);
  });

  it("evaluates a generated Loki count once at the window end and reads the single vector value", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { resultType: "vector", result: [{ metric: {}, value: [1782038600, "42"] }] } }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "loki", endpointUrl: "https://loki.example.com", surfaces: ["logs"], evidenceTypes: ["log"] });
    const evidence = await connector.search({ ...params, instant: true, query: 'sum(count_over_time({service="checkout"} [15m]))' });
    const url = new URL((global.fetch as jest.Mock).mock.calls[0][0] as string);
    expect(url.pathname).toBe("/loki/api/v1/query");
    expect(url.searchParams.get("time")).toBe(String(params.timeWindow.end.getTime() * 1_000_000));
    expect(url.searchParams.has("start")).toBe(false);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ rawContent: "42", evidenceType: "metric", title: "Loki statistic: 42" });
    expect(evidence[0].metadata.timestamp).toEqual(new Date(1782038600 * 1000));
  });

  it("reads a log search that mentions rate( as log lines, by the response type", async () => {
    const ns = "1782038600000000000";
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { resultType: "streams", result: [{ stream: {}, values: [[ns, "newest"], ["1782038000000000000", "older"]] }] } }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({ ...baseDefinition, type: "loki", endpointUrl: "https://loki.example.com", surfaces: ["logs"], evidenceTypes: ["log"] });
    const evidence = await connector.search({ ...params, query: '{service_name="checkout"} |= "rate("' });
    expect(evidence[0].rawContent).toBe("newest");
    expect(evidence[0].metadata?.timestamp).toEqual(new Date(1782038600000));
  });

  it("sends a Grafana token saved as apiKey", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => [] }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "grafana",
      endpointUrl: "https://grafana.example.com",
      credential: { apiKey: "glsa_token" },
    });
    await connector.validate();
    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer glsa_token" }) }),
    );
  });

  it("redacts a Loki secret that straddles the title length limit", async () => {
    const line = `${"x".repeat(150)} AKIAABCDEFGHIJKLMNOP tail`;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { result: [{ stream: { service: "checkout" }, values: [["1782038700000000000", line]] }] } }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "loki",
      endpointUrl: "https://loki.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });
    const evidence = await connector.search({ ...params, query: '{service="checkout"}' });
    expect(evidence[0].title).not.toMatch(/AKIA/);
    expect(evidence[0].title).toContain("[REDACTED");
  });

  it("falls back to the window end for a Loki timestamp beyond the Date range", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { result: [{ stream: { service: "checkout" }, values: [["9".repeat(30), "ERROR x"], ["9".repeat(30), "ERROR x"]] }] } }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "loki",
      endpointUrl: "https://loki.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });
    const evidence = await connector.search({ ...params, query: '{service="checkout"}' });
    expect(evidence[0].metadata.timestamp).toEqual(params.timeWindow.end);
    expect(() => sanitizeConnectorEvidence(evidence, params.budget)).not.toThrow();
  });

  it("validates Loki through its query API instead of the readiness probe", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: "success", data: [] }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "loki",
      endpointUrl: "https://loki.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });

    const result = await connector.validate();

    expect(result.status).toBe("valid");
    expect(global.fetch).toHaveBeenCalledWith(
      "https://loki.example.com/loki/api/v1/labels",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("/ready"),
      expect.anything(),
    );
  });

  it("tests a Tempo connector with the search API that reads use, not /ready", async () => {
    global.fetch = jest.fn(async (url: string) =>
      url.endsWith("/ready")
        ? { ok: false, status: 404, text: async () => "" }
        : { ok: true, status: 200, json: async () => ({ traces: [] }) },
    ) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "tempo",
      endpointUrl: "https://tempo.example.com",
      surfaces: ["traces"],
      evidenceTypes: ["trace"],
    });

    expect((await connector.validate()).status).toBe("valid");
    expect(global.fetch).toHaveBeenCalledWith("https://tempo.example.com/api/search?limit=1", expect.anything());
  });

  it("refuses a Tempo endpoint that answers with a web page", async () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => JSON.parse("<html></html>") })) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "tempo",
      endpointUrl: "https://tempo.example.com",
      surfaces: ["traces"],
      evidenceTypes: ["trace"],
    });

    expect((await connector.validate()).status).not.toBe("valid");
  });

  it("authenticates to Elasticsearch with the ApiKey scheme for an API key", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ cluster_name: "logs", status: "green", hits: { hits: [] } }) }) as unknown as typeof fetch;
    const secret = Buffer.from("VuaCfGcBCdbkQm-e5aOx:ui2lp2axTNmsyakw9tvNnw").toString("base64");
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "elasticsearch",
      endpointUrl: "https://search.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
      credential: { secret },
    });
    await connector.search({ ...params, query: "error" });
    await expect(connector.validate()).resolves.toMatchObject({ status: "valid" });
    const headers = jest.mocked(global.fetch).mock.calls.map(([, init]) => (init?.headers as Record<string, string>).Authorization);
    expect(headers).toEqual([`ApiKey ${secret}`, `ApiKey ${secret}`]);
  });

  it("rejects an Elasticsearch timestampField that is not a plain field name", async () => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "elasticsearch",
      endpointUrl: "https://search.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
      credential: { secret: "token" },
    });
    await expect(
      connector.search({ ...params, query: "error", filters: { timestampField: "x:[* TO *] OR y" } }),
    ).rejects.toThrow("timestampField must be a field name");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("retries an over-fetched log search at the row limit when the response is too large", async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValueOnce(new Error("Connector response exceeded 10485760 bytes"))
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ hits: { hits: [] } }) }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "elasticsearch",
      endpointUrl: "https://search.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });
    await expect(connector.search({ ...params, query: "error" })).resolves.toEqual([]);
    expect(global.fetch).toHaveBeenNthCalledWith(1, expect.stringMatching(/[?&]size=100(&|$)/), expect.anything());
    expect(global.fetch).toHaveBeenNthCalledWith(2, expect.stringMatching(/[?&]size=5(&|$)/), expect.anything());

    global.fetch = jest.fn().mockRejectedValue(new Error("request failed with HTTP 500")) as unknown as typeof fetch;
    await expect(connector.search({ ...params, query: "error" })).rejects.toThrow("HTTP 500");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("over-fetches Elasticsearch hits and groups documents that differ only in ids and timestamps", async () => {
    const hit = (i: number, message: string) => ({
      _id: `doc-${i}`,
      _index: "logs-checkout",
      _score: 1 + i / 100,
      _source: {
        "@timestamp": new Date(Date.UTC(2026, 5, 21, 10, 45, 59 - i)).toISOString(),
        message,
        trace: { id: (0xfeed00000000 + i).toString(16) },
        http: { response: { bytes: 100 + i } },
        service: { name: "checkout" },
        log: { level: "error" },
      },
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        hits: { hits: [...Array.from({ length: 30 }, (_, i) => hit(i, "payment gateway timeout")), hit(40, "card vault unreachable")] },
      }),
    }) as unknown as typeof fetch;
    const connector = createDirectConnector({
      ...baseDefinition,
      type: "elasticsearch",
      endpointUrl: "https://search.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
    });

    const evidence = await connector.search({ ...params, query: "error" });
    expect(global.fetch).toHaveBeenCalledWith(expect.stringMatching(/[?&]size=100(&|$)/), expect.anything());
    const sanitized = sanitizeConnectorEvidence(evidence, params.budget);
    expect(sanitized.items.map((item) => item.id)).toEqual([evidence[29].id, evidence[30].id]);
    expect(sanitized.items[0].summary).toMatch(/^×30 · first 10:45:30 · last 10:45:59 UTC/);
  });

  it("normalizes Elasticsearch search hits into log evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        hits: {
          hits: [
            {
              _id: "log-1",
              _index: "logs-checkout-2026.06.21",
              _score: 12.25,
              _source: {
                "@timestamp": "2026-06-21T10:45:00.000Z",
                message: "checkout upstream timeout error",
                service: { name: "checkout" },
                log: { level: "error" },
              },
            },
          ],
        },
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "elasticsearch",
      endpointUrl: "https://search.example.com",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
      credential: { secret: "token" },
    });
    const evidence = await connector.search({
      ...params,
      query: "service:checkout AND error",
      filters: { index: "logs-checkout-*" },
    });

    expect(evidence[0]).toMatchObject({
      source: "elasticsearch",
      title: "Elasticsearch log: checkout upstream timeout error",
      sourceUri:
        "https://search.example.com/logs-checkout-2026.06.21/_doc/log-1",
      evidenceType: "log",
      summary: "logs-checkout-2026.06.21 · checkout · error · score 12.25",
      metadata: expect.objectContaining({
        severity: "error",
        tags: expect.arrayContaining([
          "elasticsearch",
          "logs-checkout-2026.06.21",
          "checkout",
        ]),
      }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/logs-checkout-*/_search"),
      expect.objectContaining({
        method: "GET",
        cache: "no-store",
        headers: expect.objectContaining({ Authorization: "Bearer token" }),
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining(
        "q=%28service%3Acheckout+AND+error%29+AND+%40timestamp",
      ),
      expect.anything(),
    );
  });

  it("normalizes Tempo trace search results into trace evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        traces: [
          {
            traceID: "4bf92f3577b34da6a3ce929d0e0e4736",
            rootServiceName: "checkout",
            rootTraceName: "POST /checkout",
            startTimeUnixNano: "1782038700000000000",
            durationMs: 1240,
            serviceStats: {
              checkout: { spanCount: 8 },
              payments: { spanCount: 3 },
            },
            spanSets: [
              {
                spans: [
                  {
                    attributes: [
                      { key: "http.status_code", value: { intValue: 500 } },
                      { key: "status", value: { stringValue: "error" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "tempo",
      endpointUrl: "https://tempo.example.com",
      surfaces: ["traces"],
      evidenceTypes: ["trace"],
      credential: { secret: "token" },
    });
    const evidence = await connector.search({
      ...params,
      query: "service:checkout minDuration:100ms",
    });

    expect(evidence[0]).toMatchObject({
      source: "tempo",
      title: "Tempo trace: checkout POST /checkout",
      sourceUri:
        "https://tempo.example.com/api/traces/4bf92f3577b34da6a3ce929d0e0e4736",
      evidenceType: "trace",
      summary:
        "4bf92f3577b34da6a3ce929d0e0e4736 · duration 1.24s · services checkout, payments · error · attributes http.status_code=500, status=error",
      metadata: expect.objectContaining({
        severity: "error",
        tags: expect.arrayContaining([
          "tempo",
          "trace",
          "checkout",
          "service:checkout",
          "service:payments",
          "http.status_code=500",
          "status=error",
        ]),
      }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/search"),
      expect.objectContaining({
        method: "GET",
        cache: "no-store",
        headers: expect.objectContaining({ Authorization: "Bearer token" }),
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("tags=service.name%3Dcheckout"),
      expect.anything(),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("minDuration=100ms"),
      expect.anything(),
    );
  });

  it("normalizes AWS CloudWatch alarms into metric evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => `
        <DescribeAlarmsResponse>
          <DescribeAlarmsResult>
            <MetricAlarms>
              <member>
                <AlarmName>checkout-5xx-rate</AlarmName>
                <AlarmArn>arn:aws:cloudwatch:us-east-1:123456789012:alarm:checkout-5xx-rate</AlarmArn>
                <AlarmDescription>Checkout 5xx rate exceeded threshold</AlarmDescription>
                <StateValue>ALARM</StateValue>
                <StateReason>Threshold Crossed: 3 datapoints were greater than the threshold.</StateReason>
                <StateUpdatedTimestamp>2026-06-21T10:55:00.000Z</StateUpdatedTimestamp>
                <Namespace>AWS/ApplicationELB</Namespace>
                <MetricName>HTTPCode_Target_5XX_Count</MetricName>
                <Statistic>Sum</Statistic>
                <Threshold>10.0</Threshold>
                <ComparisonOperator>GreaterThanThreshold</ComparisonOperator>
              </member>
            </MetricAlarms>
          </DescribeAlarmsResult>
        </DescribeAlarmsResponse>
      `,
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "aws_cloudwatch",
      endpointUrl: "https://monitoring.us-east-1.amazonaws.com",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
      credential: {
        apiKey: "access-key",
        secret: "secret-key",
        sessionToken: "session-token",
      },
    });
    const evidence = await connector.search({ ...params, query: "checkout-" });

    expect(evidence[0]).toMatchObject({
      source: "aws_cloudwatch",
      title: "CloudWatch alarm: checkout-5xx-rate",
      evidenceType: "metric",
      metadata: expect.objectContaining({
        severity: "critical",
        tags: expect.arrayContaining(["aws", "cloudwatch", "alarm", "ALARM"]),
      }),
    });
    expect(evidence[0].summary).toContain(
      "AWS/ApplicationELB/HTTPCode_Target_5XX_Count",
    );
    expect(global.fetch).toHaveBeenCalledWith(
      "https://monitoring.us-east-1.amazonaws.com",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        headers: expect.objectContaining({
          Authorization: expect.stringContaining(
            "AWS4-HMAC-SHA256 Credential=access-key/",
          ),
          "X-Amz-Security-Token": "session-token",
        }),
        body: expect.stringContaining("Action=DescribeAlarms"),
      }),
    );
  });

  it("normalizes AWS CloudWatch GetMetricData results into metric evidence", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => `
        <GetMetricDataResponse>
          <GetMetricDataResult>
            <MetricDataResults>
              <member>
                <Id>m1</Id>
                <Label>CPUUtilization</Label>
                <StatusCode>Complete</StatusCode>
                <Timestamps>
                  <member>2026-06-21T10:59:00.000Z</member>
                </Timestamps>
                <Values>
                  <member>42.5</member>
                </Values>
              </member>
            </MetricDataResults>
          </GetMetricDataResult>
        </GetMetricDataResponse>
      `,
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "aws_cloudwatch",
      endpointUrl: "https://monitoring.us-east-1.amazonaws.com",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
      credential: { apiKey: "access-key", secret: "secret-key" },
    });
    const evidence = await connector.search({
      ...params,
      query:
        'namespace:AWS/EC2 metric:CPUUtilization dimension:"InstanceName=checkout api" stat:Average period:300',
    });

    expect(evidence[0]).toMatchObject({
      source: "aws_cloudwatch",
      title: "CloudWatch metric: CPUUtilization",
      evidenceType: "metric",
      summary: "1 datapoint · latest 42.5 · InstanceName=checkout api",
      metadata: expect.objectContaining({
        tags: expect.arrayContaining([
          "aws",
          "cloudwatch",
          "metric",
          "AWS/EC2",
          "CPUUtilization",
          "InstanceName:checkout api",
        ]),
      }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://monitoring.us-east-1.amazonaws.com",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining("Action=GetMetricData"),
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining(
          "MetricDataQueries.member.1.MetricStat.Metric.Dimensions.member.1.Name=InstanceName",
        ),
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining(
          "MetricDataQueries.member.1.MetricStat.Metric.Dimensions.member.1.Value=checkout+api",
        ),
      }),
    );
  });

  it("reports a GitLab search without a project as a query mistake", async () => {
    global.fetch = jest.fn();
    const connector = createDirectConnector({ ...baseDefinition, type: "gitlab", credential: { secret: "gitlab-token" } });
    await expect(connector.search({ ...params, query: "deploy" })).rejects.toThrow(ConnectorQueryRejectedError);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("normalizes GitLab project commits with a read-only private token", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        {
          id: "abcdef1234567890",
          short_id: "abcdef12",
          title: "Deploy checkout service",
          message: "Deploy checkout service\n\nRelease 1.2.3",
          author_name: "SRE Bot",
          committed_date: "2026-06-21T10:30:00.000Z",
          web_url: "https://gitlab.com/acme/checkout/-/commit/abcdef1234567890",
        },
      ],
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "gitlab",
      credential: { secret: "gitlab-token" },
    });
    const evidence = await connector.search({
      ...params,
      query: "project:acme/checkout deploy",
    });

    expect(evidence[0]).toMatchObject({
      source: "gitlab",
      title: "Deploy checkout service",
      sourceUri: "https://gitlab.com/acme/checkout/-/commit/abcdef1234567890",
      evidenceType: "deployment",
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/projects/acme%2Fcheckout/repository/commits"),
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ "PRIVATE-TOKEN": "gitlab-token" }),
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("since=2026-06-21T10%3A00%3A00.000Z"),
      expect.anything(),
    );
  });

  it("normalizes PagerDuty incidents within the requested time window", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        incidents: [
          {
            id: "P123",
            incident_number: 42,
            title: "Checkout latency is high",
            status: "triggered",
            urgency: "high",
            created_at: "2026-06-21T10:20:00.000Z",
            last_status_change_at: "2026-06-21T10:25:00.000Z",
            html_url: "https://acme.pagerduty.com/incidents/P123",
            service: { id: "PSVC", summary: "checkout" },
          },
        ],
      }),
    }) as unknown as typeof fetch;

    const connector = createDirectConnector({
      ...baseDefinition,
      type: "pagerduty",
      credential: { secret: "pagerduty-token" },
    });
    const evidence = await connector.search({
      ...params,
      query: "status:triggered service:checkout",
    });

    expect(evidence[0]).toMatchObject({
      source: "pagerduty",
      title: "Checkout latency is high",
      evidenceType: "event",
      metadata: expect.objectContaining({ severity: "critical" }),
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/incidents?"),
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "application/vnd.pagerduty+json;version=2",
          Authorization: "Token token=pagerduty-token",
        }),
      }),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("until=2026-06-21T11%3A00%3A00.000Z"),
      expect.anything(),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("statuses%5B%5D=triggered"),
      expect.anything(),
    );
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("limit=100"),
      expect.anything(),
    );
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("query=checkout"),
      expect.anything(),
    );
  });

  describe("marks a cut-off result as truncated", () => {
    const at = "2026-06-21T10:30:00.000Z";
    const list = <T,>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
    const commit = (index: number) => ({ sha: `sha${index}`, commit: { message: `Deploy ${index}`, committer: { date: at } } });
    const alarms = (count: number, token = "") =>
      `<DescribeAlarmsResponse><DescribeAlarmsResult><MetricAlarms>${list(count, (index) => `<member><AlarmName>a${index}</AlarmName></member>`).join("")}</MetricAlarms>${token}</DescribeAlarmsResult></DescribeAlarmsResponse>`;
    const metric = (count: number) => ({
      data: { resultType: "matrix", result: list(count, (index) => ({ metric: { app: `a${index}` }, values: [[1781000000, "1"]] })) },
    });

    // `asks` is set where the provider takes a limit: the search must request one more than it keeps.
    const cases: Array<{
      type: ConnectorDefinition["type"];
      endpointUrl?: string;
      query: string;
      body: (count: number) => unknown;
      asks?: RegExp;
    }> = [
      { type: "github", query: "repo:acme/checkout", body: (n) => ({ total_count: n, items: list(n, commit) }) },
      { type: "gitlab", query: "project:12", body: (n) => list(n, (index) => ({ id: `c${index}`, title: `Commit ${index}` })), asks: /per_page=6(&|$)/ },
      { type: "pagerduty", query: "*", body: (n) => ({ incidents: list(n, (index) => ({ id: `P${index}`, title: `Incident ${index}` })) }) },
      { type: "prometheus", endpointUrl: "https://prom.example.com", query: "up", body: (n) => ({ data: { result: list(n, (index) => ({ metric: { i: String(index) }, values: [[1781000000, "1"]] })) } }) },
      { type: "grafana", endpointUrl: "https://grafana.example.com", query: "checkout", body: (n) => list(n, (index) => ({ title: `Board ${index}`, url: `/d/${index}` })), asks: /limit=6(&|$)/ },
      { type: "kubernetes", endpointUrl: "https://k8s.example.com", query: "*", body: (n) => ({ items: list(n, (index) => ({ metadata: { name: `pod-${index}`, namespace: "prod" } })) }), asks: /limit=6(&|$)/ },
      { type: "sentry", endpointUrl: "https://sentry.io/api/0/projects/acme/checkout", query: "is:unresolved", body: (n) => list(n, (index) => ({ id: String(index), title: `Issue ${index}` })), asks: /limit=6(&|$)/ },
      { type: "datadog", query: "service:checkout", body: (n) => ({ events: list(n, (index) => ({ id: index, title: `Event ${index}` })) }) },
      { type: "loki", endpointUrl: "https://loki.example.com", query: 'sum(count_over_time({app="a"}[5m]))', body: metric },
      { type: "tempo", endpointUrl: "https://tempo.example.com", query: "{}", body: (n) => ({ traces: list(n, (index) => ({ traceID: `t${index}` })) }), asks: /limit=6(&|$)/ },
      { type: "aws_cloudwatch", endpointUrl: "https://monitoring.us-east-1.amazonaws.com", query: "*", body: (n) => alarms(n) },
    ];

    const run = async (testCase: Pick<(typeof cases)[number], "type" | "endpointUrl" | "query">, body: unknown) => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
      }) as unknown as typeof fetch;
      const connector = createDirectConnector({
        ...baseDefinition,
        type: testCase.type,
        endpointUrl: testCase.endpointUrl,
        credential: { secret: "secret", apiKey: "key", applicationKey: "app", region: "us-east-1" },
      });
      const evidence = await connector.search({ ...params, query: testCase.query, filters: { namespace: "prod" } });
      return { evidence, truncated: connector.lastSearchTruncated };
    };

    it.each(cases)("$type: more results than the row limit", async (testCase) => {
      const cut = await run(testCase, testCase.body(6));
      expect(cut.evidence).toHaveLength(5);
      expect(cut.truncated).toBe(true);
      if (testCase.asks) expect(global.fetch).toHaveBeenCalledWith(expect.stringMatching(testCase.asks), expect.anything());

      const complete = await run(testCase, testCase.body(5));
      expect(complete.evidence).toHaveLength(5);
      expect(complete.truncated).toBe(false);
    });

    it.each([
      ["github", { type: "github", query: "repo:acme/checkout" }, { incomplete_results: true, items: [commit(1)] }],
      ["pagerduty", { type: "pagerduty", query: "checkout" }, { more: true, incidents: [{ id: "P1", title: "checkout down" }] }],
      ["kubernetes", { type: "kubernetes", endpointUrl: "https://k8s.example.com", query: "*" }, { metadata: { continue: "next" }, items: [{ metadata: { name: "pod-1" } }] }],
      ["aws_cloudwatch", { type: "aws_cloudwatch", endpointUrl: "https://monitoring.us-east-1.amazonaws.com", query: "*" }, alarms(1, "<NextToken>next</NextToken>")],
    ] as const)("%s: the provider says there is more", async (_name, testCase, body) => {
      expect(await run(testCase, body)).toMatchObject({ evidence: { length: 1 }, truncated: true });
    });

    it.each([
      ["loki", "https://loki.example.com", '{app="a"}', { data: { resultType: "streams", result: [{ stream: { app: "a" }, values: list(5, (index) => [`${1781000000 + index}000000000`, `line ${index}`]) }] } }],
      ["elasticsearch", "https://es.example.com", "error", { hits: { hits: list(5, (index) => ({ _id: String(index), _source: { message: `line ${index}` } })) } }],
    ] as const)("%s: a full page after an oversized response was retried smaller", async (type, endpointUrl, query, body) => {
      const tooLarge = Object.assign(new Error("Connector response exceeded 10 bytes"));
      const ok = { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
      global.fetch = jest.fn().mockRejectedValueOnce(tooLarge).mockResolvedValue(ok) as unknown as typeof fetch;
      const connector = createDirectConnector({ ...baseDefinition, type, endpointUrl, credential: { secret: "secret" } });
      expect(await connector.search({ ...params, query })).toHaveLength(5);
      expect(connector.lastSearchTruncated).toBe(true);
    });
  });
});

describe("a 200 reply from something other than the provider", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });
  const connector = (type: ConnectorDefinition["type"]) =>
    createDirectConnector({
      id: "c1", type, riskLevel: "low", permissionLevel: "read", sideEffectLevel: "none",
      surfaces: [], evidenceTypes: [], requires: [], status: "valid", scopedServiceIds: ["s1"],
      defaultTimeWindowMinutes: 60, outputLimits: { maxRows: 5, maxBytes: 10_000, maxSeconds: 5 },
      endpointUrl: "https://source.example.com", credential: { secret: "s", apiKey: "a", applicationKey: "b" },
    });
  const search: ConnectorSearchParams = {
    query: "up", serviceId: "s1", filters: { namespace: "shop" },
    timeWindow: { start: new Date("2026-06-21T10:00:00Z"), end: new Date("2026-06-21T11:00:00Z") },
    budget: { maxRows: 5, maxBytes: 10_000, maxSeconds: 5, maxCost: 0 },
  };

  it.each(["prometheus", "grafana", "elasticsearch", "tempo", "loki", "kubernetes"] as const)(
    "fails %s validation and search on a gateway denial", async (type) => {
      global.fetch = jest.fn(async () => Response.json({ error: "Access denied" }));
      await expect(connector(type).validate()).resolves.toMatchObject({
        status: expect.not.stringMatching(/^valid$/),
        message: expect.stringContaining("Check the URL and access"),
      });
      await expect(connector(type).search(search)).rejects.toThrow("Check the URL and access");
    },
  );

  it.each([
    ["github", "repo:acme/checkout"],
    ["gitlab", "project:acme/checkout"],
    ["sentry", "is:unresolved"],
    ["pagerduty", "*"],
    ["datadog", "*"],
    ["jira", "checkout"],
    ["confluence", "checkout"],
    ["notion", "checkout"],
  ] as const)("does not read a gateway denial from %s as nothing found", async (type, query) => {
    global.fetch = jest.fn(async () => Response.json({ error: "Access denied" }));
    await expect(connector(type).search({ ...search, query })).rejects.toThrow("Check the URL and access");
  });

  it.each(["github", "gitlab", "sentry", "pagerduty", "datadog"] as const)("does not pass the %s connection test on a gateway denial", async (type) => {
    global.fetch = jest.fn(async () => Response.json({ error: "Access denied" }));
    await expect(connector(type).validate()).resolves.not.toMatchObject({ status: "valid" });
  });

  it.each([
    [{ "x-ratelimit-remaining": "0" }, "unreachable", "rate limit reached (HTTP 403)"],
    [{ "retry-after": "60" }, "unreachable", "rate limit reached (HTTP 403)"],
    [{ "x-ratelimit-remaining": "42" }, "invalid_credentials", "credentials rejected with HTTP 403"],
  ])("tells a GitHub rate limit, also sent as 403, from a refused token (%j)", async (headers, status, message) => {
    global.fetch = jest.fn(async () => new Response("{}", { status: 403, headers: headers as Record<string, string> }));
    await expect(connector("github").validate()).resolves.toMatchObject({ status, message });
    await expect(connector("github").search({ ...search, query: "repo:acme/checkout" })).rejects.toThrow(message);
  });

  it("does not turn a rate limit sent as 403 into refused Datadog keys", async () => {
    global.fetch = jest.fn(async () => new Response("{}", { status: 403, headers: { "retry-after": "60" } }));
    await expect(connector("datadog").validate()).resolves.toMatchObject({ status: "unreachable", message: "rate limit reached (HTTP 403)" });
  });

  it("fails CloudWatch validation and search on a sign-in page", async () => {
    global.fetch = jest.fn(async () => new Response("<html>Sign in</html>"));
    await expect(connector("aws_cloudwatch").validate()).resolves.toMatchObject({
      message: expect.stringContaining("Check the URL and access"),
    });
    await expect(connector("aws_cloudwatch").search({ ...search, query: "*" })).rejects.toThrow("Check the URL and access");
  });

  it.each([
    ["prometheus", { status: "success", data: { result: null } }],
    ["loki", { status: "success", data: { resultType: "streams", result: null } }],
    ["kubernetes", { kind: "PodList", items: null }],
    ["tempo", { traces: null }],
  ] as const)("reads a null list from %s as no matches", async (type, body) => {
    global.fetch = jest.fn(async () => Response.json(body));
    await expect(connector(type).search(search)).resolves.toEqual([]);
  });

  it("does not take any status field as Elasticsearch health", async () => {
    global.fetch = jest.fn(async () => Response.json({ status: "error", message: "Access denied" }));
    await expect(connector("elasticsearch").validate()).resolves.not.toMatchObject({ status: "valid" });
  });

  it("accepts the empty answer Tempo gives when nothing matches", async () => {
    for (const body of [{}, { metrics: { inspectedBytes: "0" } }]) {
      global.fetch = jest.fn(async () => Response.json(body));
      await expect(connector("tempo").validate()).resolves.toMatchObject({ status: "valid" });
      await expect(connector("tempo").search({ ...search, query: "{}" })).resolves.toEqual([]);
    }
  });

  it("marks a Tempo trace as failed from its error spans, not from a name with error in it", async () => {
    const spans = (key: string, stringValue: string) => ({ spanSets: [{ spans: [{ attributes: [{ key, value: { stringValue } }] }] }] });
    global.fetch = jest.fn(async () => Response.json({
      traces: [
        { traceID: "named", rootServiceName: "error-reporter", ...spans("status", "ok") },
        { traceID: "counted", rootServiceName: "checkout", serviceStats: { checkout: { spanCount: 4, errorCount: 2 } } },
        { traceID: "matched", rootServiceName: "checkout", ...spans("status", "error") },
      ],
    }));
    const evidence = await connector("tempo").search({ ...search, query: "{}" });
    expect(evidence.map((item) => item.metadata.severity)).toEqual([undefined, "error", "error"]);
    expect(evidence[1].summary).toContain("error");
  });

  it("reads an Elasticsearch time stored as a number", async () => {
    const at = Date.parse("2026-06-21T10:30:00Z");
    global.fetch = jest.fn(async () => Response.json({ hits: { hits: [at, at / 1000, "2026-06-21T10:30:00Z"].map((time, index) => ({ _id: String(index), _source: { "@timestamp": time, message: "boom" } })) } }));
    const evidence = await connector("elasticsearch").search(search);
    expect(evidence.map((item) => item.metadata.timestamp?.getTime())).toEqual([at, at, at]);
  });

  it("leaves tickets created after a past window out of a Jira search", async () => {
    jest.spyOn(Date, "now").mockReturnValue(search.timeWindow.end.getTime() + 86_400_000);
    global.fetch = jest.fn(async () => Response.json({ issues: [] }));
    await connector("jira").search({ ...search, query: "*" });
    await connector("jira").search({ ...search, query: "*", timeWindow: { ...search.timeWindow, end: new Date(Date.now()) } });
    const sent = jest.mocked(global.fetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get("jql"));
    expect(sent).toEqual([
      'updated >= "-1500m" AND created <= "-1440m" ORDER BY updated DESC',
      'updated >= "-1500m" ORDER BY updated DESC',
    ]);
    jest.restoreAllMocks();
  });
});
