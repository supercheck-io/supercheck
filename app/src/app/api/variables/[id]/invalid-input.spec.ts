/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), transaction: jest.fn() } }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: jest.fn(async () => ({ userId: "user", organizationId: "org", isCliAuth: true, project: { id: "p1" } })), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
import { NextRequest } from "next/server";
import { db } from "@/utils/db";
import { PUT } from "./route";

const id = "c7b6588d-e2cd-51ff-a46f-7d74c0ecb83a";

it.each([
  [{ value: "" }, "Value is required"],
  [{ description: "a".repeat(301) }, "Description must be at most 300 characters"],
])("PUT says why %j is refused, as POST does", async (body, error) => {
  const select = { from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue([{ id, projectId: "p1", key: "BASE_URL", type: "variable", isSecret: false }]) };
  jest.mocked(db.select).mockReturnValue(select as never);
  const response = await PUT(new NextRequest(`http://localhost/api/variables/${id}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error });
});

it("PUT answers 404 when the variable is deleted while it is being saved", async () => {
  const select = { from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue([{ id, projectId: "p1", key: "BASE_URL", type: "variable", isSecret: false }]) };
  jest.mocked(db.select).mockReturnValue(select as never);
  const update = jest.fn();
  const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) }), update };
  jest.mocked(db.transaction).mockImplementation(async (run) => run(tx as never));
  const response = await PUT(new NextRequest(`http://localhost/api/variables/${id}`, { method: "PUT", body: JSON.stringify({ value: "https://example.com" }) }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(404);
  await expect(response.json()).resolves.toEqual({ error: "Variable not found" });
  expect(update).not.toHaveBeenCalled();
});
