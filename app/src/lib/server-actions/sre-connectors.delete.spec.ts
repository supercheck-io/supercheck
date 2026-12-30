/** @jest-environment node */
// Permission denials ask whether the organization is pending deletion; these specs run without a database.
jest.mock("@/lib/deletion/org-state", () => {
  const overrides: Record<string, unknown> = {
    isOrgPendingDeletion: async () => false,
    isProjectDeleted: async () => false,
    isProjectOrgPending: async () => false,
    permissionDeniedResponse: async (_org: unknown, message: string) => Response.json({ error: message }, { status: 403 }),
    permissionDeniedResult: async (_org: unknown, message: string) => ({ success: false, error: message, message }),
  };
  return new Proxy({}, { get: (_t, key: string) => (key in overrides ? overrides[key] : jest.requireActual("@/lib/deletion/org-state")[key]) });
});

const mockCan = jest.fn();
const mockDelete = jest.fn();
const mockUpdate = jest.fn();
let mockFound: unknown[] = [];

jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "Project mismatch",
  requireProjectContext: jest.fn(async () => ({
    userId: "u1",
    organizationId: "o1",
    project: { id: "p1", userRole: "org_owner" },
  })),
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: (...a: unknown[]) => mockCan(...a),
}));
jest.mock("@/utils/db", () => {
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ for: async () => mockFound }) }) }),
    update: (...a: unknown[]) => mockUpdate(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  };
  return { db: { transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) } };
});

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { logAuditEvent } from "@/lib/audit-logger";
import { externalConnectors, privateAgentJobs } from "@/db/schema";
import { deleteSreConnector } from "./sre-connectors";

const id = "018f0000-0000-7000-8000-000000000001";

function deleteReturns(rows: unknown[]) {
  mockFound = rows.length ? [{ id }] : [];
  let condition: SQL | undefined;
  mockDelete.mockImplementation(() => ({
    where: (c: SQL) => {
      condition = c;
      return { returning: async () => rows };
    },
  }));
  return () => condition as SQL;
}

let jobsUpdate: { set?: Record<string, unknown>; where?: SQL } = {};
beforeEach(() => {
  jest.clearAllMocks();
  mockCan.mockReturnValue(true);
  jobsUpdate = {};
  mockUpdate.mockImplementation(() => ({
    set: (v: Record<string, unknown>) => {
      jobsUpdate.set = v;
      return { where: async (c: SQL) => { jobsUpdate.where = c; } };
    },
  }));
});

describe("deleteSreConnector", () => {
  it("deletes the row scoped to the org and project, then audits it", async () => {
    const condition = deleteReturns([{ id, name: "CloudWatch prod", type: "aws_cloudwatch" }]);

    const result = await deleteSreConnector({ id });

    expect(result).toEqual({ success: true, message: "Integration deleted" });
    expect(mockDelete).toHaveBeenCalledWith(externalConnectors);
    expect(mockCan).toHaveBeenCalledWith(
      "sre_connector",
      "delete",
      expect.objectContaining({ organizationId: "o1", project: expect.objectContaining({ id: "p1" }) }),
    );
    expect(new PgDialect().sqlToQuery(condition()).params).toEqual(
      expect.arrayContaining([id, "o1", "p1"]),
    );
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "sre_connector_deleted",
        resource: "sre_connector",
        resourceId: id,
      }),
    );
  });

  // Security review: the delete nulls the jobs' connector id, which the agent lease guards cannot match.
  it("fails the connector's queued and running agent jobs before deleting it", async () => {
    deleteReturns([{ id, name: "CloudWatch prod", type: "aws_cloudwatch" }]);

    await deleteSreConnector({ id });

    expect(mockUpdate).toHaveBeenCalledWith(privateAgentJobs);
    expect(jobsUpdate.set).toMatchObject({ status: "failed", errorCode: "connector_deleted" });
    expect(new PgDialect().sqlToQuery(jobsUpdate.where as SQL).params).toEqual(expect.arrayContaining([id, "queued", "leased", "running"]));
    expect(mockUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockDelete.mock.invocationCallOrder[0]);
  });

  it("rejects a malformed id before any permission check or delete", async () => {
    const result = await deleteSreConnector({ id: "not-a-uuid" });

    expect(result).toEqual({ success: false, error: "Invalid integration ID" });
    expect(mockCan).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("refuses without sre_connector:delete and deletes nothing", async () => {
    mockCan.mockReturnValue(false);

    const result = await deleteSreConnector({ id });

    expect(result).toMatchObject({ success: false, error: "Insufficient permissions to delete integrations" });
    expect(mockDelete).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("reports a connector outside the caller's scope as not found", async () => {
    deleteReturns([]);

    const result = await deleteSreConnector({ id });

    expect(result).toEqual({ success: false, error: "Integration not found or access denied" });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("returns a safe error when the delete throws", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFound = [{ id }];
    mockDelete.mockImplementation(() => {
      throw new Error("connection reset");
    });

    const result = await deleteSreConnector({ id });

    expect(result).toEqual({ success: false, error: "Failed to delete integration" });
    expect(logAuditEvent).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
