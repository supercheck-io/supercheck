/** @jest-environment node */
import { NextRequest } from "next/server";

let keyRows: unknown[] = [];
let clashRows: unknown[] = [];
const executed: unknown[] = [];
const updates: Record<string, unknown>[] = [];
const mockPermission = jest.fn();
const mockAudit = jest.fn();
let deletedRows: unknown[] = [];

jest.mock("@/utils/db", () => {
  const db = {
    select: () => ({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => keyRows }) }), where: () => ({ limit: async () => clashRows }) }) }),
    execute: async (q: unknown) => { executed.push(q); },
    update: () => ({
      set: (v: Record<string, unknown>) => {
        updates.push(v);
        return { where: () => ({ returning: async () => [{ id: "k1", name: "ci" }] }) };
      },
    }),
    delete: () => ({ where: () => ({ returning: async () => deletedRows }) }),
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1" } }),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...a: unknown[]) => mockPermission(...a) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));

import { DELETE, PATCH } from "./route";

const ids = { id: "11111111-1111-4111-8111-111111111111", keyId: "22222222-2222-4222-8222-222222222222" };
const patch = (body: unknown, params: { id: string; keyId: string } = ids) =>
  PATCH(
    new NextRequest("https://app.example.com/api/jobs/x/api-keys/y", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve(params) },
  );

beforeEach(() => {
  updates.length = 0;
  mockAudit.mockClear();
  deletedRows = [{ id: ids.keyId }];
  clashRows = [];
  executed.length = 0;
  keyRows = [{ id: ids.keyId, jobId: ids.id, ownerId: "u2", enabled: false }];
  mockPermission.mockImplementation((_r: string, action: string) => action === "update");
});

describe("PATCH /api/jobs/[id]/api-keys/[keyId]", () => {
  it.each([{ enabled: "x" }, { name: { a: 1 } }, { name: "" }, { name: "n".repeat(101) }, {}])("rejects invalid body %j", async (body) => {
    expect((await patch(body)).status).toBe(400);
    expect(updates).toHaveLength(0);
  });

  it("does not let a non-owner without apiKey:delete re-enable a disabled key", async () => {
    expect((await patch({ enabled: true })).status).toBe(403);
    expect(updates).toHaveLength(0);
  });

  it("lets the key owner or an apiKey:delete holder re-enable it", async () => {
    keyRows = [{ id: ids.keyId, jobId: ids.id, ownerId: "u1", enabled: false }];
    expect((await patch({ enabled: true })).status).toBe(200);
    keyRows = [{ id: ids.keyId, jobId: ids.id, ownerId: "u2", enabled: false }];
    mockPermission.mockReturnValue(true);
    expect((await patch({ enabled: true })).status).toBe(200);
  });

  it("still lets an apiKey:update holder disable or rename", async () => {
    expect((await patch({ enabled: false, name: "ci" })).status).toBe(200);
    expect(updates[0]).toMatchObject({ enabled: false, name: "ci" });
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      userId: "u1", organizationId: "o1", action: "api_key_updated", resourceId: ids.keyId,
      metadata: expect.objectContaining({ enabled: false, name: "ci", jobId: ids.id, projectId: "p1" }),
    }));
  });

  it("answers 409 when renaming onto another key's name for the same job", async () => {
    clashRows = [{ id: "other" }];
    expect((await patch({ name: "ci" })).status).toBe(409);
    expect(updates).toHaveLength(0);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("locks on the stored job id even when the URL id is upper case", async () => {
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const lower = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    keyRows = [{ id: ids.keyId, jobId: lower, ownerId: "u1", enabled: true }];
    const res = await patch({ name: "ci" }, { ...ids, id: lower.toUpperCase() });
    expect(res.status).toBe(200);
    expect(new PgDialect().sqlToQuery(executed[0]).params).toEqual([lower]);
  });
});

describe("DELETE /api/jobs/[id]/api-keys/[keyId]", () => {
  const remove = () => DELETE(new NextRequest("https://app.example.com/api/jobs/x/api-keys/y", { method: "DELETE" }), { params: Promise.resolve(ids) });

  beforeEach(() => {
    keyRows = [{ id: ids.keyId, name: "ci", jobId: ids.id }];
    mockPermission.mockReturnValue(true);
  });

  it("records who deleted the key", async () => {
    expect((await remove()).status).toBe(200);
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      userId: "u1", organizationId: "o1", action: "api_key_deleted", resourceId: ids.keyId,
      metadata: { apiKeyName: "ci", jobId: ids.id, projectId: "p1" },
    }));
  });

  it("records one deletion when a concurrent request already removed the key", async () => {
    deletedRows = [];
    expect((await remove()).status).toBe(200);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("deletes and records nothing without permission", async () => {
    mockPermission.mockReturnValue(false);
    expect((await remove()).status).toBe(403);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
