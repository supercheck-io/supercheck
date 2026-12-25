/** @jest-environment node */
jest.unmock("better-auth"); // jest.setup.ts mocks it; this spec needs the real endpoints.
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { guardProfileUpdate } from "./profile-update-guard";

const BASE = "http://localhost:3000";
const OLD_PASSWORD = "old and lowercase";

/** The guard behind the real Better Auth endpoints, as utils/auth.ts mounts it. */
function build(guarded: boolean, database: Record<string, never[]>) {
  const auth = betterAuth({
    secret: "profile-update-guard-spec-secret-0123456789",
    baseURL: BASE,
    database: memoryAdapter(database),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    ...(guarded ? { hooks: { before: createAuthMiddleware(guardProfileUpdate) } } : {}),
  });
  return async (route: string, body: unknown, cookie = "") => {
    const response = await auth.handler(
      new Request(`${BASE}/api/auth${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie },
        body: JSON.stringify(body),
      }),
    );
    const cookies = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    return { status: response.status, message: ((await response.json()) as { message?: string }).message, cookies };
  };
}

it("applies the name and password rules to new accounts, and lets an account from before them sign in, rename and change its password", async () => {
  const database = { user: [], session: [], account: [], verification: [] };
  // Created before the rules, with a password and a name that no longer pass.
  expect((await build(false, database)("/sign-up/email", { email: "old@example.com", name: "octo_cat99", password: OLD_PASSWORD })).status).toBe(200);
  const call = build(true, database);

  const signUp = (name: string, password: string) => call("/sign-up/email", { email: "new@example.com", name, password });
  expect(await signUp("   ", "Passw0rdX")).toMatchObject({ status: 400, message: "Name is required" });
  expect(await signUp("a".repeat(3000), "Passw0rdX")).toMatchObject({ status: 400, message: "Name must be 100 characters or less" });
  expect(await signUp("José Müller", OLD_PASSWORD)).toMatchObject({ status: 400, message: expect.stringMatching(/^Password must contain/) });
  expect(await signUp("José Müller", "Passw0rdX")).toMatchObject({ status: 200 });

  const { status, cookies } = await call("/sign-in/email", { email: "old@example.com", password: OLD_PASSWORD });
  expect(status).toBe(200);
  expect((await call("/update-user", { name: "octo_cat99" }, cookies)).status).toBe(200);
  expect(await call("/update-user", { name: " " }, cookies)).toMatchObject({ status: 400, message: "Name is required" });
  expect((await call("/update-user", { name: "Zoë" }, cookies)).status).toBe(200);
  expect((await call("/change-password", { currentPassword: OLD_PASSWORD, newPassword: "still lowercase" }, cookies)).status).toBe(400);
  expect((await call("/change-password", { currentPassword: OLD_PASSWORD, newPassword: "Passw0rdX" }, cookies)).status).toBe(200);
  expect((await call("/reset-password", { token: "x", newPassword: "still lowercase" })).message).toMatch(/^Password must contain/);
});
