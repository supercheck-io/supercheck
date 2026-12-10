/** @jest-environment node */
import { NextRequest } from "next/server";

let tokenRows: unknown[] = [];
let usableCount = 0;
let dupRow: { id: string } | undefined;
let lockedRow: { enabled: boolean; ownerId?: string; name?: string } | null | undefined;
const updates: Record<string, unknown>[] = [];
let updateReturnsNothing = false;
const mockRequireAuth = jest.fn();

jest.mock("@/utils/db", () => {
  const update = () => ({
    set: (v: Record<string, unknown>) => {
      updates.push(v);
      return { where: () => ({ returning: async () => (updateReturnsNothing ? [] : [{ id: "t1", name: "CI", enabled: v.enabled }]) }) };
    },
  });
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => tokenRows }) }) }),
    update,
    transaction: async (fn: (tx: unknown) => unknown) =>
      fn({ execute: async () => undefined, update, select: (cols?: Record<string, unknown>) => ({ from: () => ({ where: () => Object.assign(Promise.resolve([{ count: usableCount }]), { limit: () => { const r = cols && "id" in cols ? (dupRow ? [dupRow] : []) : lockedRow === null ? [] : [lockedRow ?? { enabled: (tokenRows[0] as { enabled?: boolean })?.enabled, ownerId: (tokenRows[0] as { ownerId?: string })?.ownerId, name: (tokenRows[0] as { name?: string })?.name }]; return Object.assign(Promise.resolve(r), { for: async () => r }); } }) }) }) }),
  };
  return { db };
});
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: (...a: unknown[]) => mockRequireAuth(...a),
  isAuthError: () => false,
}));
const mockDescendants = jest.fn();
const mockLockTree = jest.fn();
const mockLockParent = jest.fn();
const mockAudit = jest.fn();
jest.mock("@/lib/auth/cli-key-service", () => ({
  ...jest.requireActual("@/lib/auth/cli-key-service"),
  descendantKeyIds: (...a: unknown[]) => mockDescendants(...a),
  lockKeyTree: (...a: unknown[]) => mockLockTree(...a),
  lockParentKeyShared: (...a: unknown[]) => mockLockParent(...a),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));
jest.mock("@/lib/logger/pino-config", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import { PATCH } from "./route";

const tokenId = "22222222-2222-4222-8222-222222222222";
const patch = (body: unknown) =>
  PATCH(
    new NextRequest(`https://app.example.com/api/cli-tokens/${tokenId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: tokenId }) },
  );

beforeEach(() => {
  updates.length = 0;
  updateReturnsNothing = false;
  usableCount = 0;
  lockedRow = undefined;
  dupRow = undefined;
  mockRequireAuth.mockResolvedValue({ userId: "u1", organizationId: "o1", project: { id: "p1" }, isCliAuth: true, cliTokenId: "caller" });
  mockDescendants.mockResolvedValue([tokenId]);
  mockLockTree.mockReset();
  mockLockTree.mockResolvedValue([]);
  mockLockParent.mockReset();
  mockLockParent.mockResolvedValue(true);
  mockAudit.mockReset();
});

describe("PATCH /api/cli-tokens/[id]", () => {
  it("returns 404 and disables no children when the token was deleted (e.g. by logout) before the update", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true }];
    mockLockTree.mockResolvedValue(["child-1"]);
    updateReturnsNothing = true;
    const res = await patch({ enabled: false });
    expect(res.status).toBe(404);
    expect(updates).toHaveLength(1); // only the token's own update, no cascade to its children
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("refuses a CLI token re-enabling a token it did not mint", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: false }];
    mockDescendants.mockResolvedValue([]);
    const res = await patch({ enabled: true });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("re-enable");
    expect(updates).toHaveLength(0);
  });

  it("repeats the ancestry check on the locked row when the token was disabled after the first read", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true }];
    lockedRow = { enabled: false, ownerId: "u1", name: "CI" };
    mockDescendants.mockResolvedValue([]);
    const res = await patch({ enabled: true });
    expect(res.status).toBe(403);
    expect(updates).toHaveLength(0);
  });

  it("refuses a re-enable from a CLI token that was disabled after it authenticated", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: false }];
    mockLockParent.mockResolvedValue(false);
    const res = await patch({ enabled: true });
    expect(res.status).toBe(403);
    expect(mockLockParent).toHaveBeenCalledWith(expect.anything(), "caller");
    expect(updates).toHaveLength(0);
  });

  it("uses the lower-case token id for lineage when the URL has an upper-case UUID", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true }];
    mockLockTree.mockResolvedValue([]);
    const res = await PATCH(
      new NextRequest(`https://app.example.com/api/cli-tokens/${tokenId.toUpperCase()}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ id: tokenId.toUpperCase() }) },
    );
    expect(res.status).toBe(200);
    expect(mockLockTree).toHaveBeenCalledWith(expect.anything(), tokenId);
  });

  it("lets a signed-in session re-enable the owner's token without minting history", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: false }];
    mockRequireAuth.mockResolvedValue({ userId: "u1", organizationId: "o1", project: { id: "p1" }, isCliAuth: false });
    mockDescendants.mockResolvedValue([]);
    expect((await patch({ enabled: true })).status).toBe(200);
  });

  it("disables the tokens a token minted when it is disabled", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true }];
    mockLockTree.mockResolvedValue(["child"]);
    expect((await patch({ enabled: false })).status).toBe(200);
    expect(updates.filter((u) => u.enabled === false)).toHaveLength(2);
    // The tree is locked in the transaction, and each affected token gets its own audit record.
    expect(mockLockTree).toHaveBeenCalledWith(expect.anything(), tokenId);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: "child", metadata: { enabled: false, cascadedFrom: tokenId } }));
  });

  it("lets the owner re-enable their token", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: false }];
    expect((await patch({ enabled: true })).status).toBe(200);
    expect(updates[0]).toMatchObject({ enabled: true });
  });

  it("refuses to re-enable a token once the project is at the usable-key cap", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: false }];
    usableCount = 20;
    expect((await patch({ enabled: true })).status).toBe(409);
    expect(updates).toHaveLength(0);
  });

  it("does not apply the cap to a token that is already enabled", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true }];
    usableCount = 20;
    expect((await patch({ enabled: true })).status).toBe(200);
  });

  it("lets a non-owner rename an already-enabled token that sends enabled:true", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u2", enabled: true }];
    expect((await patch({ enabled: true, name: "renamed" })).status).toBe(200);
  });

  it("still blocks a non-owner from re-enabling a disabled token", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u2", enabled: false }];
    expect((await patch({ enabled: true })).status).toBe(403);
  });

  it("returns 404, not the cap error, when the token disappears before the locked re-read", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: false }];
    lockedRow = null;
    expect((await patch({ enabled: true })).status).toBe(404);
    expect(updates).toHaveLength(0);
  });

  it("refuses to re-enable another member's revoked token", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u2" }];
    expect((await patch({ enabled: true })).status).toBe(403);
    expect(updates).toHaveLength(0);
  });

  it("still lets a project admin revoke or rename another member's token", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u2" }];
    expect((await patch({ enabled: false, name: "old" })).status).toBe(200);
    expect(updates[0]).toMatchObject({ enabled: false, name: "old" });
  });

  it("returns 409 when renaming to a name another token in the project already uses", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1" }];
    dupRow = { id: "other" };
    expect((await patch({ name: "CI" })).status).toBe(409);
    expect(updates).toHaveLength(0);
  });

  it("rejects a non-owner when the locked row was revoked after the pre-read", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u2", enabled: true }];
    lockedRow = { enabled: false, ownerId: "u2" };
    expect((await patch({ enabled: true })).status).toBe(403);
    expect(updates).toHaveLength(0);
  });

  it("skips the name uniqueness check when the name is unchanged", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true, name: "CI" }];
    dupRow = { id: "other" };
    expect((await patch({ name: "CI" })).status).toBe(200);
  });

  it("checks uniqueness when the locked name differs from the pre-read name", async () => {
    tokenRows = [{ id: tokenId, projectId: "p1", jobId: null, ownerId: "u1", enabled: true, name: "CI" }];
    lockedRow = { enabled: true, ownerId: "u1", name: "renamed-meanwhile" };
    dupRow = { id: "other" };
    expect((await patch({ name: "CI" })).status).toBe(409);
    expect(updates).toHaveLength(0);
  });
});
