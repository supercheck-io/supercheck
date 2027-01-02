/** @jest-environment node */
jest.mock("@/lib/auth-context", () => ({
  authErrorResponse: () => Response.json({ error: "Authentication required" }, { status: 401 }),
  requireAuthContext: jest.fn(),
  isAuthError: (e: unknown) => (e as { name?: string })?.name === "AuthError",
}));
const mockMay = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (resource: string) => mockMay(resource) }));
const mockFound = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: mockFound }) }) }) } }));
const mockLoad = jest.fn();
jest.mock("@/lib/monitor-when-it-fails", () => ({ loadMonitorWhenItFails: (...args: unknown[]) => mockLoad(...args) }));

import { NextRequest } from "next/server";
import { requireAuthContext } from "@/lib/auth-context";
import { GET } from "./route";

const M = "44444444-4444-4444-8444-444444444444";
const get = (id = M) => GET(new NextRequest(`http://localhost/api/monitors/${id}/when-it-fails`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(requireAuthContext).mockResolvedValue({ userId: "u", organizationId: "o", project: { id: "p" } } as never);
  mockMay.mockReturnValue(true);
  mockFound.mockResolvedValue([{ id: M }]);
  mockLoad.mockResolvedValue({ channels: [], services: [], statusPages: [] });
});

it("refuses without a session, and without access to monitors", async () => {
  jest.mocked(requireAuthContext).mockRejectedValueOnce(Object.assign(new Error("x"), { name: "AuthError" }));
  expect((await get()).status).toBe(401);
  mockMay.mockReturnValue(false);
  expect((await get()).status).toBe(403);
  expect(mockLoad).not.toHaveBeenCalled();
});

it("does not find a malformed id, or a monitor outside the project", async () => {
  expect((await get("nope")).status).toBe(404);
  expect(mockFound).not.toHaveBeenCalled();
  mockFound.mockResolvedValue([]);
  expect((await get()).status).toBe(404);
  expect(mockLoad).not.toHaveBeenCalled();
});

it.each([["notification", "channels"], ["sre_service", "services"], ["status_page", "statusPages"]])("does not read what needs %s access without it", async (resource, part) => {
  mockMay.mockImplementation((asked: string) => asked !== resource);
  expect((await get()).status).toBe(200);
  expect(mockLoad).toHaveBeenCalledWith({ organizationId: "o", projectId: "p" }, M, { channels: true, services: true, statusPages: true, [part]: false });
});

it("answers 500 without details when the read fails", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  mockLoad.mockRejectedValue(new Error("secret detail"));
  const response = await get();
  expect(response.status).toBe(500);
  expect(JSON.stringify(await response.json())).not.toContain("secret");
  log.mockRestore();
});
