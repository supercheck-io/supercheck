/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: jest.fn(async () => ({ userId: "user", organizationId: "org", project: { id: "p1" } })), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
import { NextRequest } from "next/server";
import { db } from "@/utils/db";
import { GET as list } from "./route";
import { GET as getOne } from "./[id]/route";

const row = { id: "c7b6588d-e2cd-51ff-a46f-7d74c0ecb83a", projectId: "p1", key: "FILE_VAR", type: "file", value: "", encryptedValue: null, isSecret: false, storagePath: "projects/p1/variables/internal-path", createdByUserId: "user" };

beforeEach(() => {
  const rows = [row];
  const select = { from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockResolvedValue(rows), limit: jest.fn().mockResolvedValue(rows) };
  jest.mocked(db.select).mockReturnValue(select as never);
});

it("does not expose the internal storage path in list or get responses", async () => {
  const listed = await (await list()).json();
  expect(listed[0]).not.toHaveProperty("storagePath");
  expect(listed[0].createdByUserId).toBe("user");
  const one = await (await getOne(new NextRequest("http://localhost/api/variables/x"), { params: Promise.resolve({ id: row.id }) })).json();
  expect(one).not.toHaveProperty("storagePath");
});
