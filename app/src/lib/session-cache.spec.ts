/** @jest-environment node */
const getSession = jest.fn();
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: (...a: unknown[]) => getSession(...a) } } }));
jest.mock("next/headers", () => ({ headers: jest.fn().mockResolvedValue(new Headers()) }));

import { DrizzleQueryError } from "drizzle-orm/errors";
import { APIError } from "better-auth/api";
import { inspect } from "node:util";
import { getCachedAuthSession } from "./session-cache";

describe("browser session suspension", () => {
  it.each([
    ["a permanent ban", { banned: true, banExpires: null }, false],
    ["an active temporary ban", { banned: true, banExpires: new Date(Date.now() + 60_000) }, false],
    ["an expired temporary ban", { banned: true, banExpires: new Date(Date.now() - 60_000) }, true],
    ["no ban", { banned: false, banExpires: null }, true],
  ])("with %s", async (_label, ban, allowed) => {
    getSession.mockResolvedValue({ session: { token: "t" }, user: { id: "u", ...ban } });
    expect(Boolean(await getCachedAuthSession())).toBe(allowed);
  });
  it("returns null without a session", async () => {
    getSession.mockResolvedValue(null);
    expect(await getCachedAuthSession()).toBeNull();
  });
});

it("a failed session query does not carry the session token to whoever logs it", async () => {
  // What Better Auth throws when its session query fails.
  getSession.mockRejectedValue(APIError.from("INTERNAL_SERVER_ERROR", { code: "FAILED_TO_GET_SESSION", message: "Failed to get session" } as never, {
    cause: new DrizzleQueryError("select 1 from session where token = $1", ["tok_secret"], new Error("connection refused")),
  } as never));
  const error = await getCachedAuthSession().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(APIError);
  expect(inspect(error, { depth: 9 })).toContain("connection refused");
  expect(inspect(error, { depth: 9 })).not.toContain("tok_secret");
});
