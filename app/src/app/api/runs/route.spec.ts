/** @jest-environment node */

jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: jest.fn(() => false),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn() }));

import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { db } from "@/utils/db";
import { requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { GET } from "./route";

describe("GET /api/runs lists job runs only", () => {
  const wheres: SQL[] = [];
  const orderBys: unknown[][] = [];
  const selections: Record<string, unknown>[] = [];
  const offsets: number[] = [];
  let rows: unknown[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    wheres.length = 0;
    orderBys.length = 0;
    selections.length = 0;
    offsets.length = 0;
    rows = [];
    jest.mocked(requireAuthContext).mockResolvedValue({
      organizationId: "org-1",
      project: { id: "project-1" },
    } as never);
    jest.mocked(checkPermissionWithContext).mockReturnValue(true);
    // Chainable query builder; resolves to `rows` at the end of either query.
    jest.mocked(db.select).mockImplementation(((fields: Record<string, unknown>) => {
      if (fields) selections.push(fields);
      const query: Record<string, unknown> = {};
      for (const method of ["from", "innerJoin", "innerJoinLateral", "as"]) {
        query[method] = jest.fn(() => query);
      }
      query.where = jest.fn((condition: SQL) => {
        wheres.push(condition);
        return query;
      });
      query.orderBy = jest.fn((...args: unknown[]) => {
        orderBys.push(args);
        return query;
      });
      query.limit = jest.fn(() => query);
      query.offset = jest.fn((offset: number) => {
        offsets.push(offset);
        return query;
      });
      query.then = (resolve: (rows: unknown[]) => unknown) =>
        Promise.resolve(rows).then(resolve);
      return query;
    }) as never);
  });

  it.each([
    ["page=2", 1000],
    ["page=3&limit=20", 40],
    ["", 0],
  ])("starts ?%s at row %i", async (query, offset) => {
    expect((await GET(new NextRequest(`http://localhost/api/runs?${query}`))).status).toBe(200);
    expect(offsets).toEqual([offset]);
  });

  // The list query is scoped by its own where plus the lateral job lookup's; the count carries both in one.
  const queries = () => {
    expect(wheres).toHaveLength(3);
    const [job, count, list] = wheres.map((condition) => new PgDialect().sqlToQuery(condition));
    return [count, { sql: `${job.sql} ${list.sql}`, params: [...job.params, ...list.params] }];
  };

  it("scopes every query to the session's organization through the job, which excludes jobless playground runs", async () => {
    const response = await GET(new NextRequest("http://localhost/api/runs"));

    expect(response.status).toBe(200);
    for (const { sql, params } of queries()) {
      // jobs.organization_id = org: a run with job_id NULL never matches.
      expect(sql).toContain('"jobs"."organization_id" = $');
      expect(sql).toContain('"runs"."project_id" = $');
      expect(params).toEqual(expect.arrayContaining(["org-1", "project-1"]));
    }
  });

  it("shows no duration for a blocked run, whose timestamps are only queue time", async () => {
    rows = [{ count: 1, id: "run-1", status: "blocked", durationMs: 0, startedAt: new Date("2026-01-01T10:00:00Z"), completedAt: new Date("2026-01-01T10:04:00Z") }];
    const body = await (await GET(new NextRequest("http://localhost/api/runs"))).json();
    const listed = (body.data ?? body.runs ?? body).find?.((run: { id: string }) => run.id === "run-1");
    expect(listed).toBeDefined();
    expect(listed.duration).toBeNull();
  });

  it("rejects callers without permission before querying", async () => {
    jest.mocked(checkPermissionWithContext).mockReturnValue(false);
    const response = await GET(new NextRequest("http://localhost/api/runs"));
    expect(response.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it.each(["abc", "0", "-1", "2x"])("returns 400 for page=%s", async (page) => {
    expect((await GET(new NextRequest(`http://localhost/api/runs?page=${page}&limit=5`))).status).toBe(400);
  });

  it("treats a missing or empty page as page 1", async () => {
    for (const url of ["http://localhost/api/runs?limit=5", "http://localhost/api/runs?page=&limit=5"]) {
      const response = await GET(new NextRequest(url));
      expect(response.status).toBe(200);
      expect((await response.json()).pagination).toMatchObject({ page: 1, limit: 5 });
    }
  });

  it("accepts an explicit plus sign on page and limit", async () => {
    const response = await GET(new NextRequest("http://localhost/api/runs?page=%2B2&limit=%2B5"));
    expect(response.status).toBe(200);
    expect((await response.json()).pagination).toMatchObject({ page: 2, limit: 5 });
  });

  it.each(["abc", "-5", "0", "5x", "1.5"])("returns 400 for limit=%s", async (limit) => {
    const response = await GET(new NextRequest(`http://localhost/api/runs?limit=${limit}`));
    expect(response.status).toBe(400);
  });

  it("orders by start time with createdAt for queued runs, then id", async () => {
    await GET(new NextRequest("http://localhost/api/runs"));
    expect(orderBys).toHaveLength(1);
    const [byTime, byId] = orderBys[0] as SQL[];
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(byTime).sql).toMatch(/coalesce\("runs"\."started_at", "runs"\."created_at"\) desc/);
    expect(dialect.sqlToQuery(byId).sql).toContain('"runs"."id" desc');
  });

  it("flags a run as cancelled only once it has ended as error, not while it is still stopping", async () => {
    await GET(new NextRequest("http://localhost/api/runs"));
    const cancelled = selections.find((fields) => "cancelled" in fields)?.cancelled as SQL;
    const { sql } = new PgDialect().sqlToQuery(cancelled);
    expect(sql).toContain(`"runs"."status" = 'error' AND "runs"."error_details" = $`);
  });

  describe("status filter", () => {
    const whereSql = () => new PgDialect().sqlToQuery(wheres[2]);

    it("accepts cancelled and matches only user cancellations", async () => {
      const response = await GET(new NextRequest("http://localhost/api/runs?status=cancelled"));
      expect(response.status).toBe(200);
      expect(whereSql().sql).toContain(`"runs"."status" = 'error' AND "runs"."error_details" = $`);
      expect(whereSql().params).toContain("Cancellation requested by user");
    });

    it("leaves user cancellations out of error, so each run matches one filter", async () => {
      await GET(new NextRequest("http://localhost/api/runs?status=error"));
      expect(whereSql().sql).toContain(`"runs"."error_details" IS DISTINCT FROM $`);
    });

    it("answers 400 for an unknown status and lists cancelled among the valid ones", async () => {
      const response = await GET(new NextRequest("http://localhost/api/runs?status=nope"));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("cancelled");
      expect(wheres).toHaveLength(0);
    });
  });

  describe("jobId filter", () => {
    it("answers 400 for a malformed id without querying, instead of a Postgres uuid error", async () => {
      const response = await GET(new NextRequest("http://localhost/api/runs?jobId=not-a-uuid"));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid jobId" });
      expect(db.select).not.toHaveBeenCalled();
    });

    it("treats an empty jobId like no filter", async () => {
      const response = await GET(new NextRequest("http://localhost/api/runs?jobId="));
      expect(response.status).toBe(200);
      for (const condition of wheres) {
        expect(new PgDialect().sqlToQuery(condition).sql).not.toContain('"runs"."job_id" = $');
      }
    });

    it("filters by a well-formed id", async () => {
      const jobId = "00000000-0000-4000-8000-0000000000b1";
      const response = await GET(new NextRequest(`http://localhost/api/runs?jobId=${jobId}`));
      expect(response.status).toBe(200);
      const { sql, params } = new PgDialect().sqlToQuery(wheres[2]);
      expect(sql).toContain('"runs"."job_id" = $');
      expect(params).toContain(jobId);
    });

    it("keeps project and organization scoping on both queries, so another project's job id returns nothing", async () => {
      const jobId = "00000000-0000-4000-8000-0000000000b1";
      const response = await GET(new NextRequest(`http://localhost/api/runs?jobId=${jobId}`));
      expect(response.status).toBe(200);
      for (const { sql, params } of queries()) {
        expect(sql).toContain('"runs"."job_id" = $');
        expect(sql).toContain('"runs"."project_id" = $');
        expect(sql).toContain('"jobs"."organization_id" = $');
        expect(params).toEqual(expect.arrayContaining([jobId, "project-1", "org-1"]));
      }
    });

    it("checks permission before filtering by job", async () => {
      jest.mocked(checkPermissionWithContext).mockReturnValue(false);
      const response = await GET(new NextRequest("http://localhost/api/runs?jobId=00000000-0000-4000-8000-0000000000b1"));
      expect(response.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });
  });
});
