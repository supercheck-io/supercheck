/** @jest-environment node */

import { NextRequest } from "next/server";

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      monitors: {
        findFirst: jest.fn(),
      },
    },
    select: jest.fn(),
  },
}));

jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: jest.fn(),
  authErrorStatus: () => 401,
}));

jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
}));

jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}));

import { buildMonitorResultsDateRange } from "./date-range";
import { GET } from "./route";
import { GET as getStats } from "../stats/route";

const { db: mockDb } = jest.requireMock("@/utils/db") as {
  db: {
    query: {
      monitors: {
        findFirst: jest.Mock;
      };
    };
    select: jest.Mock;
  };
};

const {
  requireAuthContext: mockRequireAuthContext,
  isAuthError: mockIsAuthError,
} = jest.requireMock("@/lib/auth-context") as {
  requireAuthContext: jest.Mock;
  isAuthError: jest.Mock;
};

const { checkPermissionWithContext: mockCheckPermissionWithContext } =
  jest.requireMock("@/lib/rbac/middleware") as {
    checkPermissionWithContext: jest.Mock;
  };

describe("monitor results date filtering", () => {
  it("builds a UTC date range when no timezone offset is provided", () => {
    const range = buildMonitorResultsDateRange("2026-06-16");

    expect(range?.start.toISOString()).toBe("2026-06-16T00:00:00.000Z");
    expect(range?.end.toISOString()).toBe("2026-06-17T00:00:00.000Z");
  });

  it("builds a local calendar day range when timezone offset is provided", () => {
    const range = buildMonitorResultsDateRange("2026-06-16", -330);

    expect(range?.start.toISOString()).toBe("2026-06-15T18:30:00.000Z");
    expect(range?.end.toISOString()).toBe("2026-06-16T18:30:00.000Z");
  });

  it("rejects malformed or impossible dates", () => {
    expect(buildMonitorResultsDateRange("2026-6-16")).toBeNull();
    expect(buildMonitorResultsDateRange("2026-02-30")).toBeNull();
  });
});

describe("GET /api/monitors/[id]/results validation", () => {
  const routeContext = {
    params: Promise.resolve({ id: "monitor-1" }),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsAuthError.mockReturnValue(false);
    mockRequireAuthContext.mockResolvedValue({
      organizationId: "org-1",
      project: { id: "project-1" },
    });
    mockCheckPermissionWithContext.mockReturnValue(true);
    mockDb.query.monitors.findFirst.mockResolvedValue({
      id: "monitor-1",
      organizationId: "org-1",
      projectId: "project-1",
    });
  });

  it.each([["results", GET], ["stats", getStats]] as const)("%s checks permission before rejecting a malformed ID", async (endpoint, handler) => {
    mockCheckPermissionWithContext.mockReturnValue(false);
    const response = await handler(new NextRequest(`http://localhost/api/monitors/bad/${endpoint}`), { params: Promise.resolve({ id: "bad" }) });
    expect(response.status).toBe(403);
    expect(mockDb.query.monitors.findFirst).not.toHaveBeenCalled();
  });

  it.each([["results", GET], ["stats", getStats]] as const)("%s rejects malformed IDs before data access for permitted users", async (endpoint, handler) => {
    const response = await handler(new NextRequest(`http://localhost/api/monitors/bad/${endpoint}`), { params: Promise.resolve({ id: "bad" }) });
    expect(response.status).toBe(404);
    expect(mockDb.query.monitors.findFirst).not.toHaveBeenCalled();
  });

  it("rejects invalid date filters before querying the database", async () => {
    const request = new NextRequest(
      "http://localhost/api/monitors/monitor-1/results?date=2026-02-30"
    );

    const response = await GET(request, routeContext);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("Invalid date parameter");
    expect(mockRequireAuthContext).not.toHaveBeenCalled();
    expect(mockDb.query.monitors.findFirst).not.toHaveBeenCalled();
  });

  it("rejects non-integer pagination inputs", async () => {
    const request = new NextRequest(
      "http://localhost/api/monitors/monitor-1/results?page=1abc&limit=10"
    );

    const response = await GET(request, routeContext);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("Invalid pagination parameters");
    expect(mockRequireAuthContext).not.toHaveBeenCalled();
  });

  it("rejects a page that reaches past the result window before any data access", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/monitors/monitor-1/results?page=101&limit=100"),
      routeContext
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("page * limit");
    expect(mockRequireAuthContext).not.toHaveBeenCalled();
    expect(mockDb.query.monitors.findFirst).not.toHaveBeenCalled();
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it("never offers a page past the result window", async () => {
    const chain = (rows: unknown[]) => {
      const c: Record<string, unknown> = {};
      for (const key of ["from", "orderBy", "limit", "offset"]) c[key] = () => c;
      c.where = () => c;
      c.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve);
      return c;
    };
    mockDb.query.monitors.findFirst.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000001",
      organizationId: "org-1",
      projectId: "project-1",
    });
    mockDb.select
      .mockReturnValueOnce(chain([{ count: 100_000 }]))
      .mockReturnValueOnce(chain([]));

    const response = await GET(
      new NextRequest(
        "http://localhost/api/monitors/00000000-0000-4000-8000-000000000001/results?page=1&limit=30",
      ),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) },
    );

    expect(response.status).toBe(200);
    // 100000 rows need 3334 pages, but no page may reach past the 10000-row window: floor(10000 / 30).
    expect((await response.json()).pagination).toEqual(
      expect.objectContaining({ total: 100_000, totalPages: 333, hasNextPage: true }),
    );
  });

  it("rejects out-of-range timezone offsets", async () => {
    const request = new NextRequest(
      "http://localhost/api/monitors/monitor-1/results?date=2026-06-16&timezoneOffset=9999"
    );

    const response = await GET(request, routeContext);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("Invalid timezoneOffset parameter");
    expect(mockRequireAuthContext).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range end-of-day timezone offset", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/monitors/monitor-1/results?date=2026-03-08&timezoneOffset=300&timezoneOffsetEnd=9999"),
      routeContext,
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("timezoneOffsetEnd");
  });

  it("queries the DST day with the start offset at its start and the end offset at its end", async () => {
    const wheres: unknown[] = [];
    const chain = (rows: unknown[]) => {
      const c: Record<string, unknown> = {};
      for (const key of ["from", "orderBy", "limit", "offset"]) c[key] = () => c;
      c.where = (w: unknown) => (wheres.push(w), c);
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
      return c;
    };
    mockDb.select.mockReturnValueOnce(chain([{ count: 0 }])).mockReturnValueOnce(chain([]));
    const response = await GET(
      new NextRequest("http://localhost/api/monitors/00000000-0000-4000-8000-000000000001/results?date=2026-03-08&timezoneOffset=300&timezoneOffsetEnd=240"),
      { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) },
    );
    expect(response.status).toBe(200);
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { params } = new PgDialect().sqlToQuery(wheres[0] as never);
    const times = params.map((p) => (p instanceof Date ? p.toISOString() : p));
    expect(times).toContain("2026-03-08T05:00:00.000Z");
    expect(times).toContain("2026-03-09T04:00:00.000Z");
  });

  describe("location filter", () => {
    const monitorUuid = "00000000-0000-4000-8000-000000000001";
    const ctx = { params: Promise.resolve({ id: monitorUuid }) };
    const knownRows = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {};
      for (const key of ["from", "where", "limit"]) chain[key] = () => chain;
      chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve);
      mockDb.select.mockReturnValueOnce(chain);
    };

    it.each([
      ["results", GET],
      ["stats", getStats],
    ] as const)("%s answers 400 for a location the monitor has never used", async (endpoint, handler) => {
      knownRows([]);
      const response = await handler(
        new NextRequest(`http://localhost/api/monitors/${monitorUuid}/${endpoint}?location=nowhere`),
        ctx,
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("Unknown location");
    });

    it.each(["", "all"])("results treats location=%j as no filter", async (value) => {
      const chain = (rows: unknown[]) => {
        const c: Record<string, unknown> = {};
        for (const key of ["from", "where", "orderBy", "limit", "offset"]) c[key] = () => c;
        c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
        return c;
      };
      mockDb.select.mockReturnValueOnce(chain([{ count: 0 }])).mockReturnValueOnce(chain([]));
      const response = await GET(
        new NextRequest(`http://localhost/api/monitors/${monitorUuid}/results?location=${value}`),
        ctx,
      );
      expect(response.status).toBe(200);
      // Only the count and page queries ran: no location existence lookup.
      expect(mockDb.select).toHaveBeenCalledTimes(2);
    });
  });
  describe("status filter", () => {
    const monitorUuid = "00000000-0000-4000-8000-000000000001";
    const url = (query: string) => new NextRequest(`http://localhost/api/monitors/${monitorUuid}/results${query}`);
    const ctx = () => ({ params: Promise.resolve({ id: monitorUuid }) });
    const captureWheres = () => {
      const wheres: unknown[] = [];
      const chain = (rows: unknown[]) => {
        const c: Record<string, unknown> = {};
        for (const key of ["from", "orderBy", "limit", "offset"]) c[key] = () => c;
        c.where = (w: unknown) => (wheres.push(w), c);
        c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
        return c;
      };
      mockDb.select.mockReturnValueOnce(chain([{ count: 3 }])).mockReturnValueOnce(chain([]));
      return wheres;
    };
    const sqlOf = async (where: unknown) => {
      const { PgDialect } = await import("drizzle-orm/pg-core");
      return new PgDialect().sqlToQuery(where as never);
    };

    it("filters the page and the count to checks that were not up", async () => {
      const wheres = captureWheres();
      const response = await GET(url("?status=failed&limit=10"), ctx());
      expect(response.status).toBe(200);
      expect((await response.json()).pagination).toEqual(expect.objectContaining({ total: 3, totalPages: 1 }));
      expect(wheres).toHaveLength(2);
      for (const where of wheres) {
        const { sql, params } = await sqlOf(where);
        expect(sql).toContain('"monitor_results"."is_up" = $');
        expect(params).toContain(false);
      }
    });

    it("adds no status condition without the parameter", async () => {
      const wheres = captureWheres();
      const response = await GET(url(""), ctx());
      expect(response.status).toBe(200);
      for (const where of wheres) expect((await sqlOf(where)).sql).not.toContain('"is_up" = $');
    });

    it.each(["up", "down", "FAILED", "", "failed,up"])("rejects status=%j with 400 before auth or data access", async (value) => {
      const response = await GET(url(`?status=${encodeURIComponent(value)}`), ctx());
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Invalid status parameter. Must be "failed"');
      expect(mockRequireAuthContext).not.toHaveBeenCalled();
      expect(mockDb.query.monitors.findFirst).not.toHaveBeenCalled();
    });

    it("still answers 403 without view permission and runs no query", async () => {
      mockCheckPermissionWithContext.mockReturnValue(false);
      const response = await GET(url("?status=failed"), ctx());
      expect(response.status).toBe(403);
      expect(mockDb.query.monitors.findFirst).not.toHaveBeenCalled();
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it("still answers 401 for a missing identity", async () => {
      mockRequireAuthContext.mockRejectedValue(new Error("Authentication required"));
      mockIsAuthError.mockReturnValue(true);
      const response = await GET(url("?status=failed"), ctx());
      expect(response.status).toBe(401);
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it("hides another project's monitor as 404 before reading results", async () => {
      mockDb.query.monitors.findFirst.mockResolvedValue({ id: monitorUuid, organizationId: "org-1", projectId: "project-2" });
      const response = await GET(url("?status=failed"), ctx());
      expect(response.status).toBe(404);
      expect(mockDb.select).not.toHaveBeenCalled();
    });
  });
});
