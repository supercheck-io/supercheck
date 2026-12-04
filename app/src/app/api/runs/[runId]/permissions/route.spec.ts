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
  db: { select: jest.fn() },
}));

import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { AuthError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { GET } from "./route";

const runId = "4f87e7cf-200f-5ec1-8ce4-3edcb1590232";
const authCtx = {
  userId: "user-1",
  organizationId: "org-1",
  project: { id: "project-1", userRole: "project_editor" },
};

const where = jest.fn();
const limit = jest.fn();

const request = (id = runId) =>
  GET(new NextRequest(`http://localhost/api/runs/${id}/permissions`), {
    params: Promise.resolve({ runId: id }),
  });

const selectRows = (rows: unknown[]) => {
  limit.mockResolvedValue(rows);
  (db.select as jest.Mock).mockReturnValue({
    from: () => ({
      leftJoin: () => ({
        innerJoin: () => ({
          where: (condition: unknown) => {
            where(condition);
            return { limit };
          },
        }),
      }),
    }),
  });
};

describe("GET /api/runs/[runId]/permissions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireAuthContext as jest.Mock).mockResolvedValue(authCtx);
    (checkPermissionWithContext as jest.Mock).mockReturnValue(true);
    selectRows([]);
  });

  it("returns 400 when the run id is missing", async () => {
    const response = await request("");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Run ID is required" });
    expect(requireAuthContext).not.toHaveBeenCalled();
  });

  it("returns 401 when authentication fails", async () => {
    (requireAuthContext as jest.Mock).mockRejectedValue(
      new AuthError("Authentication required"),
    );
    const response = await request();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required" });
  });

  it("returns 403 before querying when the caller cannot view runs", async () => {
    (checkPermissionWithContext as jest.Mock).mockReturnValue(false);
    const response = await request();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Access denied" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 404 for a malformed run id without querying", async () => {
    const response = await request("not-a-uuid");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Run not found" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("scopes the lookup to the caller's project and organization", async () => {
    await request();
    const { sql, params } = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(sql).toContain('"runs"."project_id"');
    expect(sql).toContain('"projects"."organization_id"');
    expect(params).toEqual(expect.arrayContaining(["project-1", "org-1", runId]));
  });

  it("returns 404 when the run belongs to another project", async () => {
    selectRows([]);
    const response = await request();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Run not found" });
  });

  it("returns the caller role and the run ownership ids", async () => {
    selectRows([
      { runId, projectId: "project-1", organizationId: "org-1" },
    ]);
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: {
        userRole: "project_editor",
        projectId: "project-1",
        organizationId: "org-1",
      },
    });
  });

  it("returns 500 when the joined row is missing ownership ids", async () => {
    selectRows([{ runId, projectId: null, organizationId: null }]);
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Run data incomplete" });
    } finally {
      spy.mockRestore();
    }
  });

  it("maps a not-found error from the data layer to 404", async () => {
    (requireAuthContext as jest.Mock).mockRejectedValue(
      new Error("Project not found"),
    );
    const response = await request();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "Resource not found or access denied",
    });
  });

  it("returns a generic 500 without leaking unexpected error detail", async () => {
    (db.select as jest.Mock).mockImplementation(() => {
      throw new Error("password authentication failed for user supercheck");
    });
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to fetch permissions" });
    } finally {
      spy.mockRestore();
    }
  });
});
