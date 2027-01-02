/** @jest-environment node */
import { NextRequest } from "next/server";

import { AuthError, requireAuthContext } from "@/lib/auth-context";
import { searchProject } from "@/lib/project-search";
import { checkSearchRateLimit } from "@/lib/session-security";
import { GET } from "./route";

jest.mock("@/lib/auth-context", () => {
  class AuthError extends Error {}
  return {
    AuthError,
    requireAuthContext: jest.fn(),
    isAuthError: (error: unknown) => error instanceof AuthError,
    authErrorResponse: () => Response.json({ error: "Authentication required" }, { status: 401 }),
  };
});
jest.mock("@/lib/project-search", () => ({ SEARCH_MIN_LENGTH: 2, SEARCH_MAX_LENGTH: 100, searchProject: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ checkSearchRateLimit: jest.fn() }));

const context = { userId: "user-1" };
const groups = [{ type: "tests", items: [{ id: "1", name: "Checkout" }], more: false }];
const ask = (q?: string) => GET(new NextRequest(`http://localhost/api/search${q === undefined ? "" : `?q=${encodeURIComponent(q)}`}`));

beforeEach(() => {
  jest.mocked(requireAuthContext).mockResolvedValue(context as never);
  jest.mocked(checkSearchRateLimit).mockReset().mockResolvedValue({ allowed: true });
  jest.mocked(searchProject).mockReset().mockResolvedValue(groups as never);
});

it("answers with the groups for the trimmed text, never cached", async () => {
  const response = await ask("  checkout ");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ groups });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(searchProject).toHaveBeenCalledWith("checkout", context);
});

it.each([undefined, "", "a", " a ", "x".repeat(101), "ab\0"])("refuses %j without asking the database", async (q) => {
  expect((await ask(q)).status).toBe(400);
  expect(searchProject).not.toHaveBeenCalled();
});

it("refuses someone who is not signed in", async () => {
  jest.mocked(requireAuthContext).mockRejectedValue(new AuthError("no"));
  expect((await ask("checkout")).status).toBe(401);
  expect(checkSearchRateLimit).not.toHaveBeenCalled();
});

it("limits each person and says when to try again", async () => {
  jest.mocked(checkSearchRateLimit).mockResolvedValue({ allowed: false, resetTime: Date.now() + 9_500 });
  const response = await ask("checkout");
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe("10");
  expect(checkSearchRateLimit).toHaveBeenCalledWith("user-1");
  expect(searchProject).not.toHaveBeenCalled();
});

it("keeps database details out of a failure", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.mocked(searchProject).mockRejectedValue(new Error("relation secret"));
  const response = await ask("checkout");
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "Search failed" });
});
