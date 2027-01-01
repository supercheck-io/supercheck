/** @jest-environment node */
import { createVerify, generateKeyPairSync } from "node:crypto";
import { hasBalancedParentheses, parseGcpCredential, parseGcpQuery, searchGcp, signGcpJwt, validateGcp } from "./gcp-monitoring";
import { hostOf, makeContext, mockHttp, params } from "./provider-test-utils";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const keyJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "service_account", client_email: "sc@proj-123.iam.gserviceaccount.com", private_key: pem, private_key_id: "kid1", project_id: "proj-123", token_uri: "https://evil.example.com/token", ...overrides });
const cred = { secret: keyJson() };
const token = { json: { access_token: "ya29.token", expires_in: 3600 } };

describe("gcp provider", () => {
  it("validates the service account key shape", () => {
    expect(parseGcpCredential(cred).projectId).toBe("proj-123");
    expect(parseGcpCredential({ ...cred, projectId: "other-project" }).projectId).toBe("other-project");
    expect(() => parseGcpCredential({})).toThrow(/service account JSON key/);
    expect(() => parseGcpCredential({ secret: "not json" })).toThrow(/not valid JSON/);
    expect(() => parseGcpCredential({ secret: keyJson({ type: "external_account" }) })).toThrow(/service_account/);
    expect(() => parseGcpCredential({ secret: keyJson({ client_email: "a@evil.com" }) })).toThrow(/client_email/);
    expect(() => parseGcpCredential({ secret: keyJson({ project_id: "BAD ID" }) })).toThrow(/project ID/);
  });

  it("signs a verifiable RS256 JWT against the fixed token URL", () => {
    const jwt = signGcpJwt(parseGcpCredential(cred), 1_000);
    const [h, c, s] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toMatchObject({ alg: "RS256", kid: "kid1" });
    expect(claims).toMatchObject({ iss: "sc@proj-123.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", iat: 1_000, exp: 4_600 });
    expect(claims.scope).toContain("monitoring.read");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${h}.${c}`);
    expect(verifier.verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(() => signGcpJwt({ ...parseGcpCredential(cred), privateKey: "-----BEGIN PRIVATE KEY-----\nbad\n-----END PRIVATE KEY-----" }, 1)).toThrow(/could not sign/);
  });

  it("classifies queries and guards the filter", () => {
    expect(parseGcpQuery('severity>=ERROR').kind).toBe("logs");
    expect(parseGcpQuery('metric.type="a/b"').kind).toBe("metrics");
    expect(parseGcpQuery('metrics: metric.type="a/b"').filter).toBe('metric.type="a/b"');
    expect(() => parseGcpQuery("metrics: resource.type=x")).toThrow(/metric.type/);
    expect(() => parseGcpQuery('logs: a) OR (b')).toThrow(/unbalanced/);
    expect(hasBalancedParentheses('a="(" AND (b)')).toBe(true);
    expect(hasBalancedParentheses("x='a) OR (b='")).toBe(false);
    expect(hasBalancedParentheses('a) OR (timestamp > "2000-01-01"')).toBe(false);
    expect(hasBalancedParentheses('a -- (\n) OR ( -- )\n b')).toBe(false);
    expect(hasBalancedParentheses('textPayload="a--b"')).toBe(true);
    expect(parseGcpQuery("logs: *").filter).toBe("");
  });

  it("exchanges a token at the fixed endpoint, caches it, and queries logs", async () => {
    const { http, calls } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { entries: [{ timestamp: "2026-10-27T11:30:00Z", severity: "ERROR", textPayload: "db down", resource: { type: "cloud_run_revision", labels: { service_name: "checkout" } }, logName: "projects/p/logs/stderr" }, { timestamp: "2026-10-27T11:31:00Z", severity: "INFO", jsonPayload: { message: "ok" } }] } }));
    const ctx = makeContext(http, cred);
    const result = await searchGcp(ctx, params('logs: severity>=ERROR AND resource.labels.service_name="checkout"', { maxRows: 1 }));
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0].target).toBe("vendor");
    expect(new URLSearchParams(calls[0].body).get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(calls[1].url).toBe("https://logging.googleapis.com/v2/entries:list");
    expect(calls[1].headers.Authorization).toBe("Bearer ya29.token");
    const body = JSON.parse(calls[1].body as string);
    expect(body.resourceNames).toEqual(["projects/proj-123"]);
    expect(body.filter).toBe('(severity>=ERROR AND resource.labels.service_name="checkout") AND timestamp>="2026-10-27T11:00:00.000Z" AND timestamp<="2026-10-27T12:00:00.000Z"');
    expect(body.pageSize).toBe(2);
    expect(result.records).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.records[0]).toMatchObject({ evidenceType: "log", severity: "error" });
    await searchGcp(ctx, params("logs: *"));
    expect(calls.filter((c) => hostOf(c.url) === "oauth2.googleapis.com")).toHaveLength(1);
  });

  it("over-fetches log entries when the app asks for it", async () => {
    const { http, calls } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { entries: [] } }));
    await searchGcp(makeContext(http, cred), params("logs: *", { maxRows: 5, logFetchRows: 300 }));
    expect(JSON.parse(calls[1].body as string).pageSize).toBe(301);
  });

  it("queries metric time series with the window and summarises points", async () => {
    const point = (v: number, t: string) => ({ interval: { endTime: t }, value: { doubleValue: v } });
    const { http, calls } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { timeSeries: [{ metric: { type: "run.googleapis.com/request_count", labels: { response_code_class: "5xx" } }, resource: { type: "cloud_run_revision", labels: { service_name: "checkout" } }, points: [point(9, "2026-10-27T11:59:00Z"), point(1, "2026-10-27T11:58:00Z")] }] } }));
    const result = await searchGcp(makeContext(http, cred), params('metrics: metric.type="run.googleapis.com/request_count"'));
    const url = new URL(calls[1].url);
    expect(url.pathname).toBe("/v3/projects/proj-123/timeSeries");
    expect(url.searchParams.get("filter")).toBe('metric.type="run.googleapis.com/request_count"');
    expect(url.searchParams.get("interval.startTime")).toBe("2026-10-27T11:00:00.000Z");
    expect(url.searchParams.get("interval.endTime")).toBe("2026-10-27T12:00:00.000Z");
    expect(result.records[0]).toMatchObject({ evidenceType: "metric" });
    expect(JSON.parse(result.records[0].rawContent as string).stats).toMatchObject({ latest: 9, min: 1, max: 9, points: 2 });
  });

  // A stand-in for timeSeries.list: with the FULL view, pageSize counts points, and a page can end inside a series.
  const metricServer = (series: Array<{ name: string; values: number[] }>, maxPage = Infinity) => {
    const all = series.flatMap(({ name, values }) => values.map((v, i) => ({ name, v, t: new Date(Date.parse("2026-10-27T12:00:00Z") - i * 1000).toISOString() })));
    return mockHttp((req) => {
      if (hostOf(req.url) === "oauth2.googleapis.com") return token;
      const query = new URL(req.url).searchParams;
      const start = Number(query.get("pageToken") ?? 0);
      const end = start + Math.min(Number(query.get("pageSize")), maxPage);
      const grouped = new Map<string, unknown[]>();
      for (const p of all.slice(start, end)) grouped.set(p.name, [...(grouped.get(p.name) ?? []), { interval: { endTime: p.t }, value: { doubleValue: p.v } }]);
      return { json: { timeSeries: [...grouped].map(([name, points]) => ({ metric: { type: "a/b", labels: { name } }, resource: { type: "global", labels: { project_id: "p" } }, points })), ...(end < all.length ? { nextPageToken: String(end) } : {}) } };
    });
  };
  const statsOf = (record: { rawContent?: string }) => JSON.parse(record.rawContent as string).stats;
  const metricQuery = 'metrics: metric.type="a/b"';

  it("reads every point of a metric window, so an early spike is not missed", async () => {
    const values = Array.from({ length: 3000 }, (_, i) => (i === 2990 ? 500 : 1));
    const { http, calls } = metricServer([{ name: "one", values }, { name: "two", values: [7, 8] }]);
    const result = await searchGcp(makeContext(http, cred), params(metricQuery));
    expect(result.records).toHaveLength(2);
    expect(statsOf(result.records[0])).toMatchObject({ points: 3000, latest: 1, max: 500 });
    expect(statsOf(result.records[1])).toMatchObject({ points: 2, latest: 7, max: 8 });
    expect(result.truncated).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it("gives the values of a latency (distribution) metric, not only a point count", async () => {
    const point = (mean: number, t: string, count = "10") => ({ interval: { endTime: t }, value: { distributionValue: { count, mean, bucketOptions: {}, bucketCounts: [] } } });
    const { http } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { timeSeries: [{ metric: { type: "run.googleapis.com/request_latencies" }, resource: { type: "cloud_run_revision", labels: {} }, valueType: "DISTRIBUTION", points: [point(4200, "2026-10-27T11:59:00Z"), point(90, "2026-10-27T11:58:00Z", "30"), { interval: { endTime: "2026-10-27T11:57:00Z" }, value: { distributionValue: { count: "0" } } }] }] } }));
    const { records } = await searchGcp(makeContext(http, cred), params('metrics: metric.type="run.googleapis.com/request_latencies"'));
    expect(records[0].summary).toBe("mean per point (40 samples): latest 4200 · min 90 · max 4200 · 2 points");
    expect(statsOf(records[0])).toMatchObject({ valuesAre: "mean per point", samples: 40, points: 2, latest: 4200, avg: 1117.5 });
  });

  it("leaves a point without a usable mean out of the average and the sample count", async () => {
    const point = (mean: number | string, count: string) => ({ interval: { endTime: "2026-10-27T11:59:00Z" }, value: { distributionValue: { count, mean } } });
    const { http } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { timeSeries: [{ metric: { type: "a/b" }, resource: { type: "global", labels: {} }, points: [point(90, "10"), point("NaN", "30")] }] } }));
    const { records } = await searchGcp(makeContext(http, cred), params(metricQuery));
    expect(statsOf(records[0])).toMatchObject({ points: 1, samples: 10, avg: 90 });
  });

  it("takes the latest value and its time from the same point when the newest one has no samples", async () => {
    const point = (t: string, distributionValue: object) => ({ interval: { endTime: t }, value: { distributionValue } });
    const { http } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { timeSeries: [{ metric: { type: "a/b" }, resource: { type: "global", labels: {} }, points: [point("2026-10-27T11:59:00Z", { count: "0" }), point("2026-10-27T11:58:00Z", { count: "10", mean: 90 })] }] } }));
    const { records } = await searchGcp(makeContext(http, cred), params(metricQuery));
    expect(statsOf(records[0]).latest).toBe(90);
    expect(new Date(records[0].observedAt as string).toISOString()).toBe("2026-10-27T11:58:00.000Z");
  });

  it("marks metrics truncated when series, pages, time or the query itself stop short", async () => {
    const many = metricServer(Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, values: [i] })), 1);
    const capped = await searchGcp(makeContext(many.http, cred), params(metricQuery, { maxRows: 2 }));
    expect(capped).toMatchObject({ truncated: true, records: [{}, {}] });
    expect(many.calls).toHaveLength(4); // token + stops one series past the limit

    const pages = metricServer([{ name: "one", values: Array(50).fill(1) }], 1);
    expect((await searchGcp(makeContext(pages.http, cred), params(metricQuery))).truncated).toBe(true);
    expect(pages.calls).toHaveLength(11);

    const slow = metricServer([{ name: "one", values: [1, 2, 3] }], 1);
    let clock = Date.parse("2026-10-27T12:00:00Z");
    const slowCtx = { ...makeContext(slow.http, cred), now: () => (clock += 3_000) };
    const partial = await searchGcp(slowCtx, params(metricQuery, { maxSeconds: 10 }));
    expect(partial.truncated).toBe(true);
    expect(partial.records).toHaveLength(1);

    const failed = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { executionErrors: [{ code: 4 }] } }));
    expect(await searchGcp(makeContext(failed.http, cred), params(metricQuery))).toEqual({ records: [], truncated: true });
  });

  it("asks for smaller metric pages when a response is too large", async () => {
    const small = metricServer([{ name: "one", values: [4, 5] }]);
    const sizes: string[] = [];
    const http: typeof small.http = jest.fn(async (req) => {
      const size = new URL(req.url).searchParams.get("pageSize");
      if (size) sizes.push(size);
      return Number(size) > 100 ? { status: 200, text: "", truncated: true } : small.http(req);
    });
    expect(statsOf((await searchGcp(makeContext(http, cred), params(metricQuery))).records[0]).points).toBe(2);
    expect(sizes).toEqual(["2000", "100"]);
    const always = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { truncated: true }));
    await expect(searchGcp(makeContext(always.http, cred), params(metricQuery))).rejects.toThrow(/response exceeded/);
  });

  it("keeps reading logs after an empty page with a page token", async () => {
    const pages = [{ nextPageToken: "p2" }, { entries: [], nextPageToken: "p3" }, { entries: [{ textPayload: "db down", timestamp: "2026-10-27T11:01:00Z" }] }];
    let page = 0;
    const { http, calls } = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: pages[page++] }));
    const result = await searchGcp(makeContext(http, cred), params("logs: severity>=ERROR"));
    expect(result.records.map((r) => r.title)).toEqual(["Google Cloud log: db down"]);
    expect(result.truncated).toBe(false);
    const bodies = calls.slice(1).map((c) => JSON.parse(c.body as string));
    expect(bodies.map((b) => b.pageToken)).toEqual([undefined, "p2", "p3"]);
    // The other parameters must not change between pages.
    expect(new Set(bodies.map((b) => JSON.stringify({ ...b, pageToken: undefined }))).size).toBe(1);
  });

  it("does not report an unfinished log search as complete", async () => {
    const endless = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { json: { nextPageToken: "again" } }));
    expect(await searchGcp(makeContext(endless.http, cred), params("logs: *"))).toEqual({ records: [], truncated: true });
    expect(endless.calls).toHaveLength(6);

    // A later page fails: keep what was read, but only if something was read.
    const failing = (first: Record<string, unknown>) => {
      let page = 0;
      return mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : page++ ? { status: 503 } : { json: { ...first, nextPageToken: "p2" } }));
    };
    expect(await searchGcp(makeContext(failing({ entries: [{ textPayload: "x" }] }).http, cred), params("logs: *"))).toMatchObject({ records: [{}], truncated: true });
    await expect(searchGcp(makeContext(failing({}).http, cred), params("logs: *"))).rejects.toThrow(/HTTP 503/);
  });

  it("maps token and API failures", async () => {
    await expect(searchGcp(makeContext(mockHttp([{ status: 400, json: { error: "invalid_grant", error_description: "Invalid JWT Signature." } }]).http, cred), params("logs: *"))).rejects.toThrow(/invalid credentials.*Invalid JWT Signature/);
    const forbidden = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { status: 403 }));
    await expect(searchGcp(makeContext(forbidden.http, cred), params("logs: *"))).rejects.toThrow(/credentials rejected with HTTP 403/);
  });

  it("validates with monitoring and falls back to logging", async () => {
    const both = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : req.url.includes("metricDescriptors") ? { status: 403 } : { json: {} }));
    await expect(validateGcp(makeContext(both.http, cred))).resolves.toBeUndefined();
    const none = mockHttp((req) => (hostOf(req.url) === "oauth2.googleapis.com" ? token : { status: 403 }));
    await expect(validateGcp(makeContext(none.http, cred))).rejects.toThrow(/credentials rejected/);
  });
});
