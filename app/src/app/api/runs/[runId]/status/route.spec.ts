/** @jest-environment node */

jest.mock("@/lib/auth-context", () => {
  class AuthError extends Error {
    readonly status: 401 | 403;
    constructor(message: string, status: 401 | 403 = 401) {
      super(message);
      this.name = "AuthError";
      this.status = status;
    }
  }
  return {
    AuthError,
    requireAuthContext: jest.fn(),
    isAuthError: (error: unknown) => error instanceof AuthError,
    authErrorStatus: (error: unknown) =>
      error instanceof AuthError ? error.status : 401,
  };
});
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
}));
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    query: { reports: { findFirst: jest.fn() } },
  },
}));

import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { AuthError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { CLOUD_RUN_FAILURE_REASON } from "@/lib/run-failure-reason";
import { GET } from "./route";

const runId = "4f87e7cf-200f-5ec1-8ce4-3edcb1590232";
const authCtx = { userId: "user-1", project: { id: "project-1" } };

const where = jest.fn();
const limit = jest.fn();
const request = (id = runId) =>
  GET({} as Request, { params: Promise.resolve({ runId: id }) });

const selectRows = (rows: unknown[]) => {
  limit.mockResolvedValue(rows);
  (db.select as jest.Mock).mockReturnValue({
    from: () => ({
      leftJoin: () => ({ where: (condition: unknown) => {
        where(condition);
        return { limit };
      } }),
    }),
  });
};

describe("GET /api/runs/[runId]/status", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireAuthContext as jest.Mock).mockResolvedValue(authCtx);
    (checkPermissionWithContext as jest.Mock).mockReturnValue(true);
    selectRows([]);
    (db.query.reports.findFirst as jest.Mock).mockResolvedValue(undefined);
  });

  it("returns 400 when the run id is missing", async () => {
    const response = await request("");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Run ID is required" });
    expect(requireAuthContext).not.toHaveBeenCalled();
  });

  it("returns 401 with a safe message when authentication fails", async () => {
    (requireAuthContext as jest.Mock).mockRejectedValue(
      new AuthError("Authentication required"),
    );
    const response = await request();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 403 without querying when the caller cannot view jobs", async () => {
    (checkPermissionWithContext as jest.Mock).mockReturnValue(false);
    const response = await request();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Insufficient permissions" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 404 for a malformed run id without querying", async () => {
    const response = await request("not-a-uuid");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Run not found" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("scopes the lookup to the caller's project", async () => {
    await request();
    const { sql, params } = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(sql).toContain('"runs"."project_id"');
    expect(params).toContain("project-1");
    expect(params).toContain(runId);
  });

  it("returns 404 when the run is not in the caller's project", async () => {
    selectRows([]);
    const response = await request();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Run not found" });
    expect(db.query.reports.findFirst).not.toHaveBeenCalled();
  });

  it("returns the run status and an authenticated report path", async () => {
    selectRows([
      {
        id: runId,
        jobId: "job-1",
        status: "failed",
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        completedAt: new Date("2026-01-01T00:00:05.000Z"),
        durationMs: 5000,
        errorDetails: "expect failed",
      },
    ]);
    (db.query.reports.findFirst as jest.Mock).mockResolvedValue({
      s3Url: "http://rustfs/test-reports/run/index.html",
    });

    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      runId,
      jobId: "job-1",
      status: "failed",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:05.000Z",
      durationMs: 5000,
      errorDetails: "expect failed",
      cancelled: false,
      reportUrl: `/api/test-results/${runId}/report/index.html`,
    });
  });

  it("replaces raw infrastructure text on Cloud when the failed run has no report", async () => {
    selectRows([
      {
        id: runId,
        jobId: "job-1",
        status: "failed",
        startedAt: null,
        completedAt: null,
        durationMs: 0,
        errorDetails: "Unable to verify Kubernetes execution state: connect ECONNREFUSED 10.43.0.1:443",
      },
    ]);

    const body = await (await request()).json();
    expect(body.errorDetails).toBe(CLOUD_RUN_FAILURE_REASON);
    expect(JSON.stringify(body)).not.toContain("10.43.0.1");
  });

  it("treats a report row without a stored location as no report, and looks up every report type", async () => {
    selectRows([{ id: runId, jobId: "job-1", status: "failed", startedAt: null, completedAt: null, durationMs: 0, errorDetails: "connect ECONNREFUSED 10.43.0.1:443" }]);
    (db.query.reports.findFirst as jest.Mock).mockResolvedValue({ s3Url: null });

    const body = await (await request()).json();
    expect(body.errorDetails).toBe(CLOUD_RUN_FAILURE_REASON);
    const where = (db.query.reports.findFirst as jest.Mock).mock.calls[0][0].where;
    expect(new PgDialect().sqlToQuery(where).params).toEqual(expect.arrayContaining(["job", "k6_job", "test", "k6_test"]));
  });

  it("flags a user-cancelled run, which is stored as status error", async () => {
    selectRows([{ id: runId, jobId: "job-1", status: "error", startedAt: null, completedAt: null, durationMs: 0, errorDetails: "Cancellation requested by user" }]);
    (db.query.reports.findFirst as jest.Mock).mockResolvedValue(undefined);
    const body = await (await request()).json();
    expect(body).toMatchObject({ status: "error", cancelled: true });
  });

  it("does not flag a run that is still stopping after a cancel request", async () => {
    selectRows([{ id: runId, jobId: "job-1", status: "running", startedAt: null, completedAt: null, durationMs: 0, errorDetails: "Cancellation requested by user" }]);
    (db.query.reports.findFirst as jest.Mock).mockResolvedValue(undefined);
    expect(await (await request()).json()).toMatchObject({ status: "running", cancelled: false });
  });

  it("returns a null report url when the run has no stored report", async () => {
    selectRows([
      {
        id: runId,
        jobId: null,
        status: "passed",
        startedAt: null,
        completedAt: null,
        durationMs: 0,
        errorDetails: null,
      },
    ]);

    const response = await request();
    expect(response.status).toBe(200);
    expect((await response.json()).reportUrl).toBeNull();
  });

  it("returns a generic 500 without leaking internal error detail", async () => {
    (db.select as jest.Mock).mockImplementation(() => {
      throw new Error("connection refused to postgres:5432");
    });
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to fetch run status" });
    } finally {
      spy.mockRestore();
    }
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
