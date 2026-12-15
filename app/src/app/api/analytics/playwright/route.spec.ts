/** @jest-environment node */

import { NextRequest } from "next/server";

const queue: unknown[][] = [];
const wheres: unknown[] = [];
function chain() {
  const node: Record<string, unknown> = {};
  for (const m of ["from", "orderBy", "limit", "innerJoin", "groupBy"]) node[m] = () => node;
  node.where = (condition: unknown) => {
    wheres.push(condition);
    return node;
  };
  node.then = (resolve: (v: unknown[]) => unknown) => resolve(queue.shift() ?? []);
  return node;
}
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(() => chain()) } }));
jest.mock("@/lib/deletion/visibility", () => ({ liveJob: jest.fn(), liveRunOfLiveJob: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ project: { id: "p" }, organizationId: "o" })),
  isAuthError: jest.fn(() => false),
  authErrorStatus: jest.fn(),
}));

import { CLOUD_RUN_FAILURE_REASON } from "@/lib/run-failure-reason";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { GET } from "./route";

const run = (extra: Record<string, unknown>) => ({
  id: "r1", jobId: "j1", jobName: "Nightly", status: "failed", startedAt: new Date(), completedAt: new Date(), durationMs: 10,
  trigger: "manual", jobType: "playwright", ...extra,
});

async function errorsFor(rows: unknown[]) {
  queue.length = 0;
  queue.push([], rows, [{ totalRuns: 1 }], []);
  const body = await (await GET(new NextRequest("http://localhost/api/analytics/playwright"))).json();
  return body.runs.map((r: { errorDetails: string | null }) => r.errorDetails);
}

describe("playwright analytics run errors", () => {
  beforeEach(() => delete process.env.SELF_HOSTED);

  it("does not return raw infrastructure text on Cloud, but keeps a report's own failure text", async () => {
    expect(await errorsFor([run({ errorDetails: "connect ECONNREFUSED 10.43.0.1:443", hasReport: false })])).toEqual([CLOUD_RUN_FAILURE_REASON]);
    expect(await errorsFor([run({ errorDetails: "expect failed", hasReport: true })])).toEqual(["expect failed"]);
  });

  it("leaves user-cancelled runs (stored as error) out of every analytics query", async () => {
    wheres.length = 0;
    queue.length = 0;
    queue.push([], [], [{ totalRuns: 0 }], []);
    await GET(new NextRequest("http://localhost/api/analytics/playwright"));
    const runQueries = wheres.slice(1).map((w) => new PgDialect().sqlToQuery(w as SQL));
    expect(runQueries).toHaveLength(3);
    for (const q of runQueries) {
      expect(q.sql).toContain("NOT coalesce");
      expect(q.params).toContain("Cancellation requested by user");
    }
  });

  it("still truncates the text to 200 characters", async () => {
    expect((await errorsFor([run({ errorDetails: "x".repeat(300), hasReport: true })]))[0]).toHaveLength(200);
  });
});

// Cloud is the mode these specs assert; a developer's .env may set SELF_HOSTED=true.
const originalSelfHosted = process.env.SELF_HOSTED;
beforeAll(() => {
  process.env.SELF_HOSTED = "false";
});
afterAll(() => {
  if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = originalSelfHosted;
});
