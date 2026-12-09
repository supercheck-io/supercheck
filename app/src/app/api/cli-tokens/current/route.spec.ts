/** @jest-environment node */
import { NextRequest } from "next/server";

const deletes: unknown[] = [];
const mockRequireAuth = jest.fn();

jest.mock("drizzle-orm", () => ({
  inArray: (_column: unknown, ids: unknown) => ({ ids }),
}));
const childId = "44444444-4444-4444-8444-444444444444";
jest.mock("@/lib/auth/cli-key-service", () => ({ lockProjectForKeyIssuance: async () => undefined, lockKeyTree: async () => ["44444444-4444-4444-8444-444444444444"] }));
jest.mock("@/db/schema", () => ({ apikey: { id: "apikey-id" } }));
const mockAudit = jest.fn();
const tx = {
  delete: () => ({
    where: async (condition: unknown) => {
      deletes.push(condition);
    },
  }),
};
jest.mock("@/utils/db", () => ({ db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: (...a: unknown[]) => mockRequireAuth(...a),
  isAuthError: (e: unknown) => [401, 403].includes((e as { status?: number } | null)?.status ?? 0),
  authErrorStatus: (e: unknown) => (e as { status: 401 | 403 }).status,
}));
jest.mock("@/lib/logger/pino-config", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import { DELETE } from "./route";

const tokenId = "22222222-2222-4222-8222-222222222222";
const otherId = "33333333-3333-4333-8333-333333333333";
const unauthorised = () => Object.assign(new Error("Invalid or expired CLI token"), { status: 401 });

beforeEach(() => {
  deletes.length = 0;
  mockRequireAuth.mockResolvedValue({
    userId: "u1",
    organizationId: "o1",
    project: { id: "p1" },
    isCliAuth: true,
    cliTokenId: tokenId,
  });
});

describe("DELETE /api/cli-tokens/current", () => {
  it("revokes the key used to authenticate the request", async () => {
    const response = await DELETE();
    expect(response.status).toBe(200);
    expect(deletes).toEqual([{ ids: [tokenId, childId] }]); // the token and what it minted
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: childId, metadata: expect.objectContaining({ cascadedFrom: tokenId }) }));
  });

  it("cannot target another key, whatever the request asks for", async () => {
    const remove = DELETE as unknown as (request: NextRequest) => Promise<Response>;
    const request = new NextRequest(`https://app.example.com/api/cli-tokens/current?id=${otherId}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: otherId }),
    });
    expect((await remove(request)).status).toBe(200);
    expect(deletes).toEqual([{ ids: [tokenId, childId] }]); // the token and what it minted
  });

  it("returns 401 without revoking anything when unauthenticated", async () => {
    mockRequireAuth.mockRejectedValue(unauthorised());
    expect((await DELETE()).status).toBe(401);
    expect(deletes).toHaveLength(0);
  });

  it("keeps a 403 when the key's owner lost access, without revoking", async () => {
    mockRequireAuth.mockRejectedValue(Object.assign(new Error("no access"), { status: 403 }));
    expect((await DELETE()).status).toBe(403);
    expect(deletes).toHaveLength(0);
  });

  it("returns 401 for a session that used no key", async () => {
    mockRequireAuth.mockResolvedValue({ userId: "u1", organizationId: "o1", project: { id: "p1" }, isCliAuth: false });
    expect((await DELETE()).status).toBe(401);
    expect(deletes).toHaveLength(0);
  });
});
