/** @jest-environment node */
import { PgDialect } from "drizzle-orm/pg-core";

const ORG = "018f0000-0000-7000-8000-00000000000a";
const PROJECT = "018f0000-0000-7000-8000-00000000000b";
const CURRENT = "018f0000-0000-7000-8000-0000000000c1";
const SERVICE = "018f0000-0000-7000-8000-0000000000e1";

// Each select() consumes the next queued result and records its where() clause.
const queue: unknown[][] = [];
const whereClauses: unknown[] = [];
function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const name of ["from", "innerJoin", "leftJoin", "orderBy"]) c[name] = () => c;
  c.where = (clause: unknown) => {
    whereClauses.push(clause);
    return c;
  };
  c.limit = () => Promise.resolve(result);
  c.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(result).then(resolve);
  return c;
}
jest.mock("@/utils/db", () => ({
  db: {
    select: () => chain(queue.shift() ?? []),
    selectDistinct: () => chain(queue.shift() ?? []),
  },
}));

import { findOpenSimilarIncidents, findSimilarIncidents, scoreCandidate, similarIncidentPromptLines, tokenizeTitle } from "./similar-incidents";

const dialect = new PgDialect();
const render = (clause: unknown) => dialect.sqlToQuery(clause as never);

beforeEach(() => {
  queue.length = 0;
  whereClauses.length = 0;
});

describe("tokenizeTitle", () => {
  it("drops stopwords, short and numeric tokens and dedupes", () => {
    expect(tokenizeTitle("Checkout API error 500 - checkout latency high")).toEqual(["checkout", "api", "latency"]);
  });
});

describe("scoreCandidate", () => {
  const ctx = { serviceId: SERVICE, tokens: ["checkout", "latency"], signatureIds: new Set(["sig"]) };
  it("adds service, alert and title signals", () => {
    const all = scoreCandidate({ id: "sig", title: "Checkout latency", resolvedAt: null, primaryServiceId: SERVICE }, ctx);
    expect(all.matchedOn).toEqual(["service", "alert", "title"]);
    expect(all.score).toBe(3 + 3 + 2);
    expect(scoreCandidate({ id: "x", title: "Billing outage", resolvedAt: null, primaryServiceId: "other" }, ctx).score).toBe(0);
  });
});

describe("findSimilarIncidents", () => {
  it("returns nothing when the incident is not in the caller's tenancy", async () => {
    queue.push([]);
    await expect(findSimilarIncidents({ organizationId: ORG, projectId: PROJECT, incidentId: CURRENT })).resolves.toEqual([]);
    const sql = render(whereClauses[0]);
    expect(sql.params).toEqual(expect.arrayContaining([CURRENT, ORG, PROJECT]));
  });

  it("scopes every query by organization and project, resolved status and the 180 day window", async () => {
    queue.push([{ title: "Checkout latency spike", primaryServiceId: SERVICE }]);
    queue.push([{ sourceId: "mon-1", dedupKey: null }]);
    queue.push([{ incidentId: "018f0000-0000-7000-8000-0000000000c2" }]);
    queue.push([
      {
        id: "018f0000-0000-7000-8000-0000000000c2",
        incidentNumber: 7,
        title: "Checkout latency earlier",
        severity: "sev2",
        primaryServiceId: SERVICE,
        serviceName: "checkout",
        resolvedAt: new Date("2026-09-01"),
        // An older evidence brief stored whole: readers get its summary paragraph, clipped.
        rootCauseSummary: `# Incident Investigation Report\n\n## Report Details\n- **Severity**: sev2\n\n## Executive Summary\n${"x".repeat(500)}`,
        // The cut at 300 characters falls inside the password.
        resolutionSummary: `${"y".repeat(260)} {"password":"fake-${"z".repeat(80)}"}`,
      },
      {
        id: "018f0000-0000-7000-8000-0000000000c3",
        incidentNumber: 8,
        title: "Unrelated",
        severity: "sev3",
        primaryServiceId: null,
        serviceName: null,
        resolvedAt: new Date("2026-09-02"),
        rootCauseSummary: null,
        resolutionSummary: null,
      },
    ]);

    const result = await findSimilarIncidents({ organizationId: ORG, projectId: PROJECT, incidentId: CURRENT });

    expect(result).toHaveLength(1);
    expect(result[0].matchedOn).toEqual(["service", "alert", "title"]);
    expect(result[0].rootCauseSummary?.length).toBeLessThanOrEqual(300);
    expect(result[0].rootCauseSummary).toMatch(/^x+/);
    expect(result[0].resolutionSummary).toContain("[REDACTED]");
    expect(result[0].resolutionSummary).not.toContain("fake-");
    // where[0]=current incident, [1]=alerts, [2]=signature matches, [3]=candidates
    for (const clause of whereClauses.slice(0, 4)) {
      expect(render(clause).params).toEqual(expect.arrayContaining([ORG, PROJECT]));
    }
    const candidateSql = render(whereClauses[3]);
    expect(candidateSql.params).toEqual(expect.arrayContaining(["resolved", CURRENT]));
    expect(candidateSql.sql).toContain("ILIKE");
    expect(candidateSql.sql).toContain('"resolved_at" >=');
  });

  it("formats bounded prompt lines", () => {
    const lines = similarIncidentPromptLines([
      {
        id: "a", incidentNumber: 1, title: "T", severity: "sev1", serviceName: "svc", resolvedAt: null,
        rootCauseSummary: "cause", resolutionSummary: null, matchedOn: ["service"], score: 3,
      },
    ]);
    expect(lines[0]).toBe('#1 "T"; service=svc; matched=service; root cause: cause');
  });
});

describe("findOpenSimilarIncidents", () => {
  const scope = { organizationId: ORG, projectId: PROJECT, incidentId: CURRENT };
  beforeEach(() => {
    queue.length = 0;
    whereClauses.length = 0;
  });
  it("returns open incidents sharing two title tokens or the service, scoped to the tenant and excluding the new one", async () => {
    queue.push([
      { id: "a", incidentNumber: 47, title: "Checkout API returning 404", status: "acknowledged", resolvedAt: null, primaryServiceId: null },
      { id: "b", incidentNumber: 46, title: "Checkout slow", status: "triggered", resolvedAt: null, primaryServiceId: null },
      { id: "c", incidentNumber: 40, title: "Login broken", status: "triggered", resolvedAt: null, primaryServiceId: SERVICE },
    ]);
    const found = await findOpenSimilarIncidents({ ...scope, title: "Checkout API returning 404", primaryServiceId: SERVICE });
    expect(found.map((i) => i.incidentNumber)).toEqual([47, 40]);
    const sql = new PgDialect().sqlToQuery(whereClauses[0] as never);
    expect(sql.sql).toContain("<>");
    expect(sql.sql).toContain(")::int + (");
    expect(sql.sql).toContain(") >= 2");
    expect(sql.params).toEqual(expect.arrayContaining([ORG, PROJECT, "resolved", CURRENT, SERVICE, "(^|[^a-z0-9])checkout([^a-z0-9]|$)", "(^|[^a-z0-9])returning([^a-z0-9]|$)"]));
  });
  it("matches whole title tokens in SQL, so \"auth\" does not match \"OAuth\"", async () => {
    await findOpenSimilarIncidents({ ...scope, title: "Auth API unavailable", primaryServiceId: null });
    const { sql, params } = render(whereClauses[0]);
    expect(sql).toContain("~*");
    const patterns = params.filter((p): p is string => typeof p === "string" && p.startsWith("(^|"));
    const matches = (title: string) => patterns.filter((p) => new RegExp(p, "i").test(title)).length;
    expect(matches("OAuth API errors")).toBe(1);
    expect(matches("Auth API errors")).toBe(2);
  });
  it("skips the query when there is nothing to match on", async () => {
    await expect(findOpenSimilarIncidents({ ...scope, title: "the 404", primaryServiceId: null })).resolves.toEqual([]);
    expect(whereClauses).toHaveLength(0);
  });
  it("skips the query for a one-word title with no service, which can never match", async () => {
    await expect(findOpenSimilarIncidents({ ...scope, title: "Checkout", primaryServiceId: null })).resolves.toEqual([]);
    expect(whereClauses).toHaveLength(0);
  });
});
