/** @jest-environment node */
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: () => false,
}));
const mockAudit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: async (_org: string, error: string) => Response.json({ error }, { status: 403 }) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));

const mockTx = { select: (...a: unknown[]) => mockDb.select(...a), delete: jest.fn(), insert: jest.fn() };
const mockDb = {
  select: jest.fn(),
  transaction: jest.fn(async (fn: (tx: typeof mockTx) => Promise<void>) => fn(mockTx)),
};
jest.mock("@/utils/db", () => ({
  db: {
    select: (...a: unknown[]) => mockDb.select(...a),
    transaction: (...a: unknown[]) => (mockDb.transaction as (...x: unknown[]) => unknown)(...a),
  },
}));

import { NextRequest } from "next/server";
import { requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { PATCH, POST } from "./route";

const REQ = "44444444-4444-4444-8444-444444444444";
const TAG = "55555555-5555-4555-8555-555555555555";
const params = { params: Promise.resolve({ id: REQ }) };
const post = (body: string) =>
  POST(new NextRequest("http://x/api/requirements/r/tags", { method: "POST", body }), params);

function selectRows(...results: unknown[][]) {
  mockDb.select.mockReset();
  for (const rows of results) {
    const q: Record<string, unknown> = {};
    for (const k of ["from", "where", "innerJoin"]) q[k] = () => q;
    q.limit = () => Promise.resolve(rows);
    q.for = () => Promise.resolve(rows);
    q.orderBy = () => Promise.resolve(rows);
    q.then = (res: (v: unknown) => unknown) => Promise.resolve(rows).then(res);
    mockDb.select.mockReturnValueOnce(q);
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  (requireAuthContext as jest.Mock).mockResolvedValue({ organizationId: "o", project: { id: "p" } });
  mockTx.delete.mockReturnValue({ where: () => Promise.resolve() });
  mockTx.insert.mockReturnValue({ values: () => Promise.resolve() });
});

describe("POST /api/requirements/[id]/tags", () => {
  it("400 on invalid JSON instead of a 500", async () => {
    expect((await post("{nope")).status).toBe(400);
  });

  it("400 when tag ids are not uuids or exceed the cap", async () => {
    expect((await post(JSON.stringify({ tagIds: ["not-a-uuid"] }))).status).toBe(400);
    const many = Array.from({ length: 11 }, (_, i) => `55555555-5555-4555-8555-${String(i).padStart(12, "0")}`);
    expect((await post(JSON.stringify({ tagIds: many }))).status).toBe(400);
  });

  it("replaces tags inside one transaction", async () => {
    selectRows([{ id: REQ }], [{ id: TAG }], [{ id: REQ }], []);
    const res = await post(JSON.stringify({ tagIds: [TAG] }));
    expect(res.status).toBe(200);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.delete).toHaveBeenCalledTimes(1);
    expect(mockTx.insert).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "requirement_tags_updated", metadata: { tagIds: [TAG], projectId: "p" } }), expect.anything(), { strict: true, actor: expect.anything() });
  });
});

describe("PATCH /api/requirements/[id]/tags", () => {
  const TAG2 = "66666666-6666-4666-8666-666666666666";
  const patch = (body: unknown) =>
    PATCH(new NextRequest("http://x/api/requirements/r/tags", { method: "PATCH", body: JSON.stringify(body) }), params);
  const onConflictDoNothing = jest.fn(async () => undefined);
  const values = jest.fn(() => ({ onConflictDoNothing }));
  beforeEach(() => {
    (checkPermissionWithContext as jest.Mock).mockReturnValue(true);
    mockTx.insert.mockReturnValue({ values });
  });

  it("403 without requirement:update, before anything is read or changed", async () => {
    selectRows();
    (checkPermissionWithContext as jest.Mock).mockReturnValue(false);
    expect((await patch({ add: [TAG] })).status).toBe(403);
    expect(checkPermissionWithContext).toHaveBeenCalledWith("requirement", "update", expect.anything());
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("404 for a requirement of another project", async () => {
    selectRows([]);
    expect((await patch({ add: [TAG] })).status).toBe(404);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("400 for a tag of another project", async () => {
    selectRows([{ id: REQ }], []);
    expect((await patch({ add: [TAG] })).status).toBe(400);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("400 when the requirement would hold more than 10 tags", async () => {
    selectRows([{ id: REQ }], [{ id: TAG }], [{ id: REQ }], [{ count: 11 }]);
    expect((await patch({ add: [TAG] })).status).toBe(400);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("adds and removes in one transaction, with an audit event", async () => {
    selectRows([{ id: REQ }], [{ id: TAG }], [{ id: REQ }], [{ count: 2 }], [{ id: TAG, name: "a" }]);
    const res = await patch({ add: [TAG], remove: [TAG2] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: TAG, name: "a" }]);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.delete).toHaveBeenCalledTimes(1);
    expect(values).toHaveBeenCalledWith([{ requirementId: REQ, tagId: TAG }]);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "requirement_tags_updated", resource: "requirement", resourceId: REQ, metadata: { add: [TAG], remove: [TAG2], projectId: "p" } }),
      expect.anything(),
      { strict: true, actor: expect.anything() },
    );
  });
});
