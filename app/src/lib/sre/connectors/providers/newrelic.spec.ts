/** @jest-environment node */
import { assertReadOnlyNrql, newRelicGraphqlUrl, nrqlStatisticsError, prepareNrql, searchNewRelic, validateNewRelic } from "./newrelic";
import { makeContext, mockHttp, params, WINDOW } from "./provider-test-utils";

const cred = { apiKey: "NRAK-secret", accountId: "1234567" };
const ok = (results: unknown[]) => ({ json: { data: { actor: { account: { nrql: { results } } } } } });

describe("new relic provider", () => {
  it("rejects non-NRQL, multi-statement and out-of-window queries", () => {
    expect(() => assertReadOnlyNrql("DROP TABLE x")).toThrow(/NRQL/);
    expect(() => assertReadOnlyNrql("SELECT 1 FROM Log; SELECT 2")).toThrow(/single statement/);
    expect(() => assertReadOnlyNrql("SELECT count(*) FROM Log COMPARE WITH 1 week ago")).toThrow(/COMPARE WITH/);
    expect(() => assertReadOnlyNrql("")).toThrow(/empty/);
    expect(() => assertReadOnlyNrql("FROM Log SELECT message")).not.toThrow();
  });

  it.each([
    "SELECT message FROM Log -- newest first",
    "SELECT message FROM Log // newest first",
    "SELECT message FROM Log /* newest first",
    "SELECT message FROM Log SINCE/**/90 days ago",
    String.raw`SELECT message FROM Log WHERE a = 'x\'y' -- 'hidden'`,
  ])("rejects comments, which could cut off the window and limit: %s", (query) => {
    expect(() => prepareNrql(query, WINDOW, 10)).toThrow(/comments/);
  });

  it("allows comment characters inside quoted values", () => {
    expect(() => assertReadOnlyNrql("SELECT count(*) FROM Log WHERE url LIKE 'https://a.example/%' AND flag = \"--force\"")).not.toThrow();
  });

  it("replaces user SINCE/UNTIL with the investigation window and adds a limit", () => {
    const nrql = prepareNrql("SELECT count(*) FROM Transaction SINCE 3 days ago UNTIL now", WINDOW, 10);
    expect(nrql).toBe("SELECT count(*) FROM Transaction LIMIT 10 SINCE '2026-10-27T11:00:00+0000' UNTIL '2026-10-27T12:00:00+0000'");
    expect(prepareNrql("SELECT message FROM Log LIMIT 5 since '2020-01-01'", WINDOW, 10)).toBe("SELECT message FROM Log LIMIT 5 SINCE '2026-10-27T11:00:00+0000' UNTIL '2026-10-27T12:00:00+0000'");
  });

  it("does not edit quoted literals and handles decimal SINCE values", () => {
    expect(prepareNrql("SELECT count(*) FROM Log WHERE message LIKE '%error since deploy%' SINCE 1.5 hours ago", WINDOW, 10)).toBe("SELECT count(*) FROM Log WHERE message LIKE '%error since deploy%' LIMIT 10 SINCE '2026-10-27T11:00:00+0000' UNTIL '2026-10-27T12:00:00+0000'");
    expect(prepareNrql("SELECT message FROM Log WHERE message = 'limit 5'", WINDOW, 10)).toContain("LIMIT 10 SINCE");
  });

  it("requires aggregation for statistics", () => {
    expect(nrqlStatisticsError("SELECT message FROM Log")).toMatch(/aggregation/);
    expect(nrqlStatisticsError("SELECT count(*) FROM Log")).toBeNull();
  });

  it("selects the US or EU endpoint", () => {
    expect(newRelicGraphqlUrl({})).toBe("https://api.newrelic.com/graphql");
    expect(newRelicGraphqlUrl({ region: "EU" })).toBe("https://api.eu.newrelic.com/graphql");
    expect(newRelicGraphqlUrl({ region: "US" })).toBe("https://api.newrelic.com/graphql");
    expect(() => newRelicGraphqlUrl({ region: "eu-west" })).toThrow("must be us or eu");
  });

  it("sends the NerdGraph request with API-Key auth and a bound variable", async () => {
    const { http, calls } = mockHttp([ok([{ message: "boom error", timestamp: Date.parse("2026-10-27T11:10:00Z"), level: "ERROR" }])]);
    const result = await searchNewRelic(makeContext(http, { ...cred, region: "eu" }), params("SELECT message FROM Log WHERE level = 'ERROR'"));
    expect(calls[0].url).toBe("https://api.eu.newrelic.com/graphql");
    expect(calls[0].target).toBe("vendor");
    expect(calls[0].headers["API-Key"]).toBe("NRAK-secret");
    const body = JSON.parse(calls[0].body as string);
    expect(body.query).toContain("account(id: 1234567)");
    expect(body.query).toContain("timeout: 10");
    expect(body.variables.nrql).toContain("SINCE '2026-10-27T11:00:00+0000'");
    expect(body.query).not.toContain("SELECT");
    expect(result.records[0]).toMatchObject({ evidenceType: "log", severity: "error", observedAt: "2026-10-27T11:10:00.000Z" });
    expect(new URL(result.records[0].sourceUri).hostname).toBe("one.eu.newrelic.com");
  });

  it("types aggregations over Log as metrics and does not over-fetch them", async () => {
    const { http, calls } = mockHttp([ok([{ count: 3, beginTimeSeconds: 1761562800 }])]);
    const result = await searchNewRelic(makeContext(http, cred), params("SELECT count(*) FROM Log TIMESERIES", { maxRows: 5, logFetchRows: 100 }));
    expect(result.records[0].evidenceType).toBe("metric");
    expect(JSON.parse(calls[0].body as string).variables.nrql).toContain("LIMIT 6 ");
  });

  it("over-fetches only Log queries when the app asks for it", async () => {
    const { http, calls } = mockHttp([ok([]), ok([])]);
    await searchNewRelic(makeContext(http, cred), params("SELECT message FROM Log", { maxRows: 5, logFetchRows: 100 }));
    expect(JSON.parse(calls[0].body as string).variables.nrql).toContain("LIMIT 101");
    await searchNewRelic(makeContext(http, cred), params("SELECT count(*) FROM Transaction", { maxRows: 5, logFetchRows: 100 }));
    expect(JSON.parse(calls[1].body as string).variables.nrql).toContain("LIMIT 6 ");
  });

  it("truncates results to the row budget", async () => {
    const { http } = mockHttp([ok(Array.from({ length: 5 }, (_, i) => ({ "count": i })))]);
    const result = await searchNewRelic(makeContext(http, cred), params("SELECT count(*) FROM Transaction", { maxRows: 2 }));
    expect(result.records).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.records[0].evidenceType).toBe("metric");
  });

  it("maps GraphQL auth and query errors", async () => {
    const authFail = { json: { errors: [{ message: "Not authorized" }] } };
    await expect(searchNewRelic(makeContext(mockHttp([authFail]).http, cred), params("SELECT 1 FROM Log"))).rejects.toThrow(/credentials rejected/);
    const bad = { json: { errors: [{ message: "Syntax error near FROM" }] } };
    await expect(searchNewRelic(makeContext(mockHttp([bad]).http, cred), params("SELECT 1 FROM Log"))).rejects.toThrow(/rejected the query: Syntax error/);
    await expect(searchNewRelic(makeContext(mockHttp([{ status: 401 }]).http, cred), params("SELECT 1 FROM Log"))).rejects.toThrow(/HTTP 401/);
  });

  it.each([
    ["the account", { data: { actor: { account: null } } }],
    ["the query result", { data: { actor: { account: { nrql: null } } } }],
  ])("fails instead of reporting no rows when New Relic leaves out %s", async (_name, json) => {
    await expect(searchNewRelic(makeContext(mockHttp([{ json: { data: { actor: { account: { nrql: { results: [] } } } } } }]).http, cred), params("SELECT 1 FROM Log"))).resolves.toEqual({ records: [], truncated: false });
    await expect(searchNewRelic(makeContext(mockHttp([{ json }]).http, cred), params("SELECT 1 FROM Log"))).rejects.toThrow("New Relic returned no result");
  });

  it("validates credentials and account access", async () => {
    await expect(validateNewRelic(makeContext(mockHttp([{}]).http, { apiKey: "k" }))).rejects.toThrow(/account ID/);
    await expect(validateNewRelic(makeContext(mockHttp([{}]).http, { accountId: "1" }))).rejects.toThrow(/User API key/);
    await expect(validateNewRelic(makeContext(mockHttp([{ json: { data: { actor: { account: null } } } }]).http, cred))).rejects.toThrow(/cannot read/);
    await expect(validateNewRelic(makeContext(mockHttp([{ json: { data: { actor: { account: { name: "A" } } } } }]).http, cred))).resolves.toBeUndefined();
  });
});

describe("new relic time series", () => {
  const start = WINDOW.start.getTime() / 1000;
  const buckets = (row: (i: number) => Record<string, unknown>) =>
    Array.from({ length: 60 }, (_, i) => ({ beginTimeSeconds: start + i * 60, endTimeSeconds: start + (i + 1) * 60, ...row(i) }));
  const search = async (results: unknown[], maxRows = 25) =>
    searchNewRelic(makeContext(mockHttp([ok(results)]).http, cred), params("SELECT count(*) FROM TransactionError TIMESERIES", { maxRows }));

  it("reads an aggregation over spans as a metric, and plain spans as traces", async () => {
    const spans = async (query: string, results: unknown[]) =>
      (await searchNewRelic(makeContext(mockHttp([ok(results)]).http, cred), params(query, { maxRows: 5 }))).records;
    const latency = await spans("SELECT average(duration.ms) FROM Span WHERE service.name = 'api' TIMESERIES", buckets((i) => ({ "average.duration.ms": i >= 50 ? 900 : 20 })));
    expect(latency).toHaveLength(1);
    expect(latency[0]).toMatchObject({ evidenceType: "metric", summary: expect.stringContaining("max=900") });
    expect((await spans("SELECT * FROM Span", [{ name: "GET /cart", "duration.ms": 20 }]))[0].evidenceType).toBe("trace");
    for (const quoted of ["name = 'facet'", 'name = "count(x)"', String.raw`name = 'it\'s a timeseries'`])
      expect((await spans(`SELECT * FROM Span WHERE ${quoted}`, [{ name: "GET /cart", "duration.ms": 20 }]))[0].evidenceType).toBe("trace");
  });

  it("keeps the rows when they hold text, such as the version, instead of splitting the series", async () => {
    const result = await search(buckets((i) => ({ count: i >= 50 ? 900 : 10, "latest.appVersion": i >= 50 ? "1.5" : "1.4" })).slice(48, 52));
    expect(result.records.map((r) => r.summary)).toEqual([expect.stringContaining("1.4"), expect.stringContaining("1.4"), expect.stringContaining("1.5"), expect.stringContaining("1.5")]);
    const faceted = await search(buckets(() => ({ facet: "web", host: "web", count: 1 })));
    expect(faceted.records).toHaveLength(1);
  });

  it("summarizes all buckets, so a spike at the end is not cut off", async () => {
    const result = await search(buckets((i) => ({ count: i >= 50 ? 900 : 0 })));
    expect(result.truncated).toBe(false);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ evidenceType: "metric", observedAt: "2026-10-27T11:59:00.000Z", title: "New Relic series: count" });
    expect(result.records[0].summary).toBe("60 time buckets; last=900 min=0 max=900 (at 2026-10-27T11:50:00.000Z) avg=150");
  });

  it("keeps every facet and every value as its own series", async () => {
    const rows = ["/", "/pay"].flatMap((facet) => buckets(() => ({ facet, name: facet, count: facet.length, "percentile.duration": { "95": 1.5 }, "average.duration": null })));
    const result = await search(rows, 3);
    expect(result.records.map((r) => r.title)).toEqual(["New Relic series: count (facet=/, name=/)", "New Relic series: percentile.duration.95 (facet=/, name=/)", "New Relic series: count (facet=/pay, name=/pay)"]);
    expect(new Set(result.records.map((r) => JSON.stringify(r.hashInput))).size).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it("returns the rows when the values are not numbers", async () => {
    const version = await search(buckets((i) => ({ "latest.appVersion": i < 30 ? "1.4.0" : "1.5.0" })), 5);
    expect(version.records).toHaveLength(5);
    expect(version.records[0].summary).toContain("latest.appVersion=1.4.0");
    expect(version.truncated).toBe(true);
    const hosts = await search(buckets(() => ({ "uniques.host": ["web-1", "web-2"] })).slice(0, 3));
    expect(hosts.records.map((r) => r.rawContent)).toEqual(Array(3).fill(expect.stringContaining('"web-2"')));
  });

  it("keeps facets with a numeric name apart", async () => {
    const result = await search([200, 500].flatMap((facet) => buckets(() => ({ facet, count: facet === 500 ? 7 : 90 }))));
    expect(result.records.map((r) => r.title)).toEqual(["New Relic series: count (facet=200)", "New Relic series: count (facet=500)"]);
  });
});

it("asks for one facet more than it keeps, so a cut page is marked", async () => {
  const { http, calls } = mockHttp([
    { json: { data: { actor: { account: { nrql: { results: [{ facet: "api", count: 3 }, { facet: "web", count: 2 }, { facet: "cart", count: 1 }] } } } } } },
  ]);
  const result = await searchNewRelic(
    makeContext(http, { apiKey: "k", accountId: "123" }),
    params("SELECT count(*) FROM Transaction FACET appName", { maxRows: 2 }),
  );
  expect(JSON.parse(calls[0].body as string).variables.nrql).toContain("LIMIT 3 ");
  expect([result.records.length, result.truncated]).toEqual([2, true]);
});
