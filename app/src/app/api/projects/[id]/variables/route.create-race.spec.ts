/** @jest-environment node */
const mockReturning = jest.fn();
jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    insert: () => ({ values: () => ({ returning: () => mockReturning() }) }),
  },
}));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(async () => ({ userId: "u1", isCliAuth: true })), isAuthError: () => false, authErrorStatus: () => 401 }));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(() => true),
  resolveProjectPermissionContext: jest.fn(async () => ({ organizationId: "org-1", project: { id: "p" } })),
}));
jest.mock("@/lib/encryption", () => ({ encryptValue: jest.fn(() => "ciphertext") }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/s3-proxy", () => ({ getS3Client: jest.fn() }));
jest.mock("@/lib/creators", () => ({ loadCreators: jest.fn() }));

import { NextRequest } from "next/server";
import { POST } from "./route";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const create = () =>
  POST(
    new NextRequest("http://localhost/api/projects/x/variables", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "MY_KEY", value: "v" }),
    }),
    { params: Promise.resolve({ id: PROJECT_ID }) },
  );

describe("project variable create race", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => undefined));

  it("maps a unique violation wrapped in `cause` to 400", async () => {
    mockReturning.mockRejectedValue(Object.assign(new Error("Failed query"), { cause: { code: "23505" } }));
    const res = await create();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Variable with this name already exists" });
  });

  it("keeps a generic failure a 500", async () => {
    mockReturning.mockRejectedValue(new Error("boom"));
    expect((await create()).status).toBe(500);
  });
});
