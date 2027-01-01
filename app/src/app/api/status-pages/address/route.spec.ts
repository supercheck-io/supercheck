/** @jest-environment node */
const checkStatusPageAddress = jest.fn();
jest.mock("@/lib/status-pages/service", () => ({
  checkStatusPageAddress: (...args: unknown[]) => checkStatusPageAddress(...args),
  httpStatusForServiceError: (code: string) => (code === "busy" ? 429 : 500),
}));
const auth = { userId: "u1", organizationId: "o1", project: { id: "p1" } };
const requireAuthContext = jest.fn();
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: () => requireAuthContext(),
  isAuthError: (error: Error) => error.message === "Authentication required",
  authErrorStatus: () => 401,
}));
const allowed = new Set<string>();
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (_resource: string, action: string) => allowed.has(action) }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: async (_id: string, error: string) => Response.json({ error }, { status: 403 }) }));

import { NextRequest } from "next/server";
import { GET } from "./route";

const PAGE = "0192f0c1-1111-7000-8000-000000000001";
const get = async (query: string) => {
  const response = await GET(new NextRequest(`http://localhost/api/status-pages/address?${query}`));
  return { status: response.status, body: await response.json() };
};

beforeEach(() => {
  checkStatusPageAddress.mockReset().mockResolvedValue({ ok: true, data: { available: true } });
  requireAuthContext.mockReset().mockResolvedValue(auth);
  allowed.clear();
  allowed.add("update");
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it.each(["create", "update"])("answers someone who may %s status pages, within their organization", async (action) => {
  allowed.clear();
  allowed.add(action);
  expect(await get(`name=harbor-goods&statusPageId=${PAGE}`)).toEqual({ status: 200, body: { available: true } });
  expect(checkStatusPageAddress).toHaveBeenCalledWith(auth, "harbor-goods", PAGE);
});

it("refuses a visitor and someone who may only look", async () => {
  requireAuthContext.mockRejectedValueOnce(new Error("Authentication required"));
  expect((await get("name=harbor-goods")).status).toBe(401);
  allowed.clear();
  expect((await get("name=harbor-goods")).status).toBe(403);
  expect(checkStatusPageAddress).not.toHaveBeenCalled();
});

it.each(["", "name=", `name=${"a".repeat(256)}`, "name=abc&statusPageId=nope"])("refuses ?%s", async (query) => {
  expect((await get(query)).status).toBe(400);
  expect(checkStatusPageAddress).not.toHaveBeenCalled();
});

it("says when there were too many checks, and hides what went wrong inside", async () => {
  checkStatusPageAddress.mockResolvedValueOnce({ ok: false, code: "busy", message: "Too many checks." });
  expect(await get("name=abc")).toEqual({ status: 429, body: { error: "Too many checks." } });
  checkStatusPageAddress.mockRejectedValueOnce(new Error("connection string"));
  expect(await get("name=abc")).toEqual({ status: 500, body: { error: "Could not check the address" } });
});
