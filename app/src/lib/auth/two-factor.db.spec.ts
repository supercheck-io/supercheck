/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, like } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { setSessionCookie } from "better-auth/cookies";
import { makeSignature, symmetricDecrypt } from "better-auth/crypto";
import { admin, twoFactor } from "better-auth/plugins";
import { createOTP } from "@better-auth/utils/otp";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
const sentEmails: Array<{ to: string; subject: string }> = [];
// SET NX stand-in for the lock-notice claim.
const redisKeys = new Set<string>();
jest.mock("@/lib/queue", () => ({
  getRedisConnection: async () => ({
    status: "ready",
    set: async (key: string, _value: string, _px: string, _ms: number, nx: string) => {
      if (nx === "NX" && redisKeys.has(key)) return null;
      redisKeys.add(key);
      return "OK";
    },
  }),
}));
jest.mock("@/lib/email-service", () => ({
  EmailService: {
    getInstance: () => ({
      sendEmail: async (email: { to: string; subject: string }) => {
        sentEmails.push({ to: email.to, subject: email.subject });
        return { success: true };
      },
    }),
  },
}));

// @react-email/render needs a dynamic import Jest cannot run; templates.spec.tsx checks the content.
jest.mock("@/lib/email-renderer", () => ({
  renderTwoFactorChangeEmail: async ({ change }: { change: "enabled" | "disabled" | "backup_codes" | "reset_by_admin" | "locked" }) => ({
    subject: jest.requireActual("@/emails/two-factor-change").twoFactorChangeSubject(change),
    html: "",
    text: "",
  }),
}));

import { allowSessionForTwoFactorUser, resetTwoFactor, revokeTrustedDevices, twoFactorAfter, twoFactorBefore } from "./two-factor";
import { CHALLENGE_PAGE, TRUST_DEVICE_COOKIE, TWO_FACTOR_COOKIE, gateSocialSignIn, twoFactorSocialGate } from "./two-factor-gate";

const SECRET = "test-secret-for-two-factor-0123456789abcdef";
const BASE = "http://localhost:3000";
const execFileAsync = promisify(execFile);
const dbName = `two_factor_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let auth: ReturnType<typeof buildAuth>;

/** Stands in for /callback/:id: signs the user in, then redirects like the OAuth callback does. */
const fakeSocialCallback = (): BetterAuthPlugin => ({
  id: "test-social-callback",
  endpoints: {
    testCallback: createAuthEndpoint("/test/callback", { method: "POST" }, async (ctx) => {
      const { userId } = ctx.body as { userId: string };
      const user = await ctx.context.internalAdapter.findUserById(userId);
      const session = await ctx.context.internalAdapter.createSession(userId);
      await setSessionCookie(ctx, { session, user: user! });
      throw ctx.redirect(`${BASE}/invite/abc?x=1`);
    }),
    testMintSession: createAuthEndpoint("/test/mint-session", { method: "POST" }, async (ctx) => {
      const { userId } = ctx.body as { userId: string };
      await ctx.context.internalAdapter.createSession(userId);
      return ctx.json({ ok: true });
    }),
  },
  hooks: {
    after: [{ matcher: (c) => c.path === "/test/callback", handler: createAuthMiddleware(gateSocialSignIn) }],
  },
});

// Mirrors the two-factor parts of utils/auth.ts.
function buildAuth() {
  return betterAuth({
    secret: SECRET,
    baseURL: BASE,
    database: drizzleAdapter(mockDatabase, { provider: "pg", schema: schema.authSchema }),
    emailAndPassword: { enabled: true },
    socialProviders: { google: { clientId: "test", clientSecret: "test" } },
    advanced: { database: { generateId: () => uuidv7() } },
    rateLimit: { enabled: false },
    hooks: {
      before: createAuthMiddleware(twoFactorBefore),
      after: createAuthMiddleware(twoFactorAfter),
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, ctx) => {
            if (ctx?.path === "/test/callback") return; // Stands in for the allowed /callback/:id.
            if (!(await allowSessionForTwoFactorUser(session, ctx))) {
              throw new APIError("FORBIDDEN", { message: "Two-factor verification required" });
            }
          },
        },
      },
    },
    plugins: [
      twoFactor({ issuer: "Supercheck", allowPasswordless: true, backupCodeOptions: { amount: 10, storeBackupCodes: "encrypted" } }),
      twoFactorSocialGate(),
      admin({ defaultRole: "project_viewer" }), // Adds session.impersonatedBy, as in production.
      fakeSocialCallback(),
    ],
  });
}

type Jar = Map<string, string>;
const jarHeader = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

async function call(route: string, body: unknown, jar: Jar = new Map()) {
  const response = await auth.handler(
    new Request(`${BASE}/api/auth${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: jarHeader(jar) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  for (const raw of response.headers.getSetCookie()) {
    const [pair, ...attrs] = raw.split(";");
    const [name, ...rest] = pair.split("=");
    const expired = attrs.some((a) => /max-age=0/i.test(a.trim()));
    if (expired || rest.join("=") === "") jar.delete(name.trim());
    else jar.set(name.trim(), rest.join("="));
  }
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: response.status, json, location: response.headers.get("location"), jar };
}

const sessionCookie = "better-auth.session_token";
const hasSession = (jar: Jar) => jar.has(sessionCookie);

/** A code the user has not used yet: forgets the last used step, as if it was used longer ago. Keep the result to replay it. */
async function currentCode(userId: string): Promise<string> {
  await mockDatabase.update(schema.twoFactor).set({ lastTotpStep: null }).where(eq(schema.twoFactor.userId, userId));
  const [row] = await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId));
  const secret = await symmetricDecrypt({ key: SECRET, data: row.secret });
  return createOTP(secret, { period: 30, digits: 6 }).totp();
}

async function backupCodes(userId: string): Promise<string[]> {
  const [row] = await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId));
  return JSON.parse(await symmetricDecrypt({ key: SECRET, data: row.backupCodes }));
}

/** A session cookie for a session row inserted directly, for states the API cannot create. */
async function sessionJar(userId: string, { ageMs = 0, impersonatedBy }: { ageMs?: number; impersonatedBy?: string } = {}) {
  const token = randomUUID().replaceAll("-", "");
  await mockDatabase.insert(schema.session).values({
    token,
    userId,
    impersonatedBy,
    expiresAt: new Date(Date.now() + 86_400_000),
    createdAt: new Date(Date.now() - ageMs),
    updatedAt: new Date(Date.now() - ageMs),
  });
  return new Map([[sessionCookie, encodeURIComponent(`${token}.${await makeSignature(token, SECRET)}`)]]);
}

const sessionsOf = (userId: string) => mockDatabase.select().from(schema.session).where(eq(schema.session.userId, userId));

/** Signs up, then turns on 2FA. Returns the user id and the jar of the (rotated) enrolling session. */
async function enrolledUser(password = "correct-horse-battery") {
  const email = `${randomUUID()}@example.com`;
  const signUp = await call("/sign-up/email", { email, password, name: "Ada" });
  expect(signUp.status).toBe(200);
  const userId = (signUp.json.user as { id: string }).id;
  const jar = signUp.jar;
  const enable = await call("/two-factor/enable", { password }, jar);
  expect(enable.status).toBe(200);
  const verify = await call("/two-factor/verify-totp", { code: await currentCode(userId) }, jar);
  expect(verify.status).toBe(200);
  return { userId, email, password, jar };
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  auth = buildAuth();
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(() => {
  sentEmails.length = 0;
});

describe("two-factor sign-in", () => {
  it("pins the plugin cookie names the social gate reuses", () => {
    const constants = readFileSync(path.join(path.dirname(require.resolve("better-auth")), "plugins/two-factor/constant.mjs"), "utf8");
    expect(constants).toContain(`TWO_FACTOR_COOKIE_NAME = "${TWO_FACTOR_COOKIE}"`);
    expect(constants).toContain(`TRUST_DEVICE_COOKIE_NAME = "${TRUST_DEVICE_COOKIE}"`);
  });

  it("turns 2FA on only after a verified code, signs out other sessions and emails the user", async () => {
    const password = "correct-horse-battery";
    const email = `${randomUUID()}@example.com`;
    const signUp = await call("/sign-up/email", { email, password, name: "Ada" });
    const userId = (signUp.json.user as { id: string }).id;
    const other = await call("/sign-in/email", { email, password });
    expect(hasSession(other.jar)).toBe(true);

    expect((await call("/two-factor/enable", { password: "wrong-password" }, signUp.jar)).status).toBe(400);
    expect((await call("/two-factor/enable", { password }, signUp.jar)).status).toBe(200);
    const [pending] = await mockDatabase.select().from(schema.user).where(eq(schema.user.id, userId));
    expect(pending.twoFactorEnabled).toBe(false);

    expect((await call("/two-factor/verify-totp", { code: await currentCode(userId) }, signUp.jar)).status).toBe(200);
    const [enabled] = await mockDatabase.select().from(schema.user).where(eq(schema.user.id, userId));
    expect(enabled.twoFactorEnabled).toBe(true);
    const sessions = await sessionsOf(userId);
    expect(sessions).toHaveLength(1); // Only the rotated enrolling session survives.
    expect((await call("/get-session", undefined, signUp.jar)).json.user).toBeTruthy();
    await new Promise((r) => setImmediate(r));
    expect(sentEmails).toEqual([{ to: email, subject: "[Supercheck] Two-factor authentication turned on" }]);
  });

  it("password sign-in creates no session until the second factor is verified", async () => {
    const { userId, email, password } = await enrolledUser();
    const before = (await sessionsOf(userId)).length;
    const signIn = await call("/sign-in/email", { email, password });
    expect(signIn.json.twoFactorRedirect).toBe(true);
    expect(hasSession(signIn.jar)).toBe(false);
    expect(await sessionsOf(userId)).toHaveLength(before);

    expect((await call("/two-factor/verify-totp", { code: "000000" }, signIn.jar)).status).toBe(401);
    const ok = await call("/two-factor/verify-totp", { code: await currentCode(userId) }, signIn.jar);
    expect(ok.status).toBe(200);
    expect(hasSession(ok.jar)).toBe(true);
  });

  it("a backup code works once", async () => {
    const { userId, email, password } = await enrolledUser();
    const [code] = await backupCodes(userId);
    const first = await call("/sign-in/email", { email, password });
    expect((await call("/two-factor/verify-backup-code", { code }, first.jar)).status).toBe(200);
    const second = await call("/sign-in/email", { email, password });
    expect((await call("/two-factor/verify-backup-code", { code }, second.jar)).status).toBe(401);
  });

  it("social sign-in is challenged: the session is removed and the challenge keeps the return path", async () => {
    const { userId } = await enrolledUser();
    const before = (await sessionsOf(userId)).length;
    const cb = await call("/test/callback", { userId });
    expect(cb.status).toBe(302);
    expect(cb.location).toBe(`${BASE}${CHALLENGE_PAGE}?next=${encodeURIComponent("/invite/abc?x=1")}`);
    expect(hasSession(cb.jar)).toBe(false);
    expect(await sessionsOf(userId)).toHaveLength(before);

    const ok = await call("/two-factor/verify-totp", { code: await currentCode(userId), trustDevice: true }, cb.jar);
    expect(ok.status).toBe(200);
    expect(hasSession(ok.jar)).toBe(true);

    // A trusted device skips the challenge on the next social sign-in, and the grant rotates.
    const trusted = new Map([...ok.jar].filter(([k]) => k.endsWith(TRUST_DEVICE_COOKIE)));
    const oldTrust = [...trusted.values()][0];
    const again = await call("/test/callback", { userId }, trusted);
    expect(again.location).toBe(`${BASE}/invite/abc?x=1`);
    expect(hasSession(again.jar)).toBe(true);
    expect([...again.jar.values()]).not.toContain(oldTrust);

    // After revocation (password change, reset) the same cookie no longer skips the challenge.
    const rotated = new Map([...again.jar].filter(([k]) => k.endsWith(TRUST_DEVICE_COOKIE)));
    await revokeTrustedDevices(userId);
    const revoked = await call("/test/callback", { userId }, rotated);
    expect(revoked.location).toContain(CHALLENGE_PAGE);
    expect(hasSession(revoked.jar)).toBe(false);
  });

  it("social sign-in fails closed when the new session cannot be deleted", async () => {
    const { userId } = await enrolledUser();
    const adapter = (await auth.$context).internalAdapter;
    const spy = jest.spyOn(adapter, "deleteSession").mockRejectedValue(new Error("db down"));
    try {
      const cb = await call("/test/callback", { userId });
      expect(cb.status).toBe(302);
      expect(cb.location).toBe(`${BASE}/sign-in?error=two_factor`);
      expect(hasSession(cb.jar)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("a social sign-in for a user without 2FA is untouched", async () => {
    const email = `${randomUUID()}@example.com`;
    const signUp = await call("/sign-up/email", { email, password: "correct-horse-battery", name: "Bo" });
    const cb = await call("/test/callback", { userId: (signUp.json.user as { id: string }).id });
    expect(cb.location).toBe(`${BASE}/invite/abc?x=1`);
    expect(hasSession(cb.jar)).toBe(true);
  });

  it("refuses a session for a 2FA user from any path outside the two-factor flow", async () => {
    const { userId } = await enrolledUser();
    expect((await call("/test/mint-session", { userId })).status).toBe(403);
    const plain = await call("/sign-up/email", { email: `${randomUUID()}@example.com`, password: "correct-horse-battery", name: "C" });
    expect((await call("/test/mint-session", { userId: (plain.json.user as { id: string }).id })).status).toBe(200);
  });

  it("refuses ID-token social sign-in", async () => {
    const res = await call("/sign-in/social", { provider: "google", idToken: { token: "x" } });
    expect(res.status).toBe(400);
  });
});

describe("an authenticator code works once", () => {
  const challenge = async (user: { email: string; password: string }) => (await call("/sign-in/email", user)).jar;
  const failures = async (userId: string) =>
    (await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId)))[0].failedVerificationCount;

  it("refuses a used code at the next sign-in, as an ordinary wrong code", async () => {
    const { userId, email, password } = await enrolledUser();
    const code = await currentCode(userId);
    expect((await call("/two-factor/verify-totp", { code }, await challenge({ email, password }))).status).toBe(200);

    const second = await challenge({ email, password });
    const wrong = await call("/two-factor/verify-totp", { code: "abcdef" }, second);
    const replay = await call("/two-factor/verify-totp", { code }, second);
    expect(replay.status).toBe(401);
    expect(replay.json).toEqual(wrong.json);
    expect(hasSession(replay.jar)).toBe(false);
    expect(await failures(userId)).toBe(2); // Counts toward the lockout.
  });

  it("accepts one of several parallel sign-ins with the same code", async () => {
    const { userId, email, password } = await enrolledUser();
    const jars = await Promise.all([1, 2, 3, 4].map(() => challenge({ email, password })));
    const code = await currentCode(userId);
    const results = await Promise.all(jars.map((jar) => call("/two-factor/verify-totp", { code }, jar)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401]);
  });

  it("refuses the code that turned 2FA on, and earlier codes, but accepts the next one", async () => {
    const password = "correct-horse-battery";
    const email = `${randomUUID()}@example.com`;
    const signUp = await call("/sign-up/email", { email, password, name: "Ada" });
    const userId = (signUp.json.user as { id: string }).id;
    await call("/two-factor/enable", { password }, signUp.jar);
    // Fixed at mid-step, so the test cannot cross a 30-second boundary.
    const step = Math.floor(Date.now() / 30_000);
    const clock = jest.spyOn(Date, "now").mockReturnValue(step * 30_000 + 15_000);
    try {
      const [row] = await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId));
      const otp = createOTP(await symmetricDecrypt({ key: SECRET, data: row.secret }), { period: 30, digits: 6 });
      expect((await call("/two-factor/verify-totp", { code: await otp.hotp(step) }, signUp.jar)).status).toBe(200);
      const jar = await challenge({ email, password });
      expect((await call("/two-factor/verify-totp", { code: await otp.hotp(step) }, jar)).status).toBe(401);
      expect((await call("/two-factor/verify-totp", { code: await otp.hotp(step - 1) }, jar)).status).toBe(401);
      expect((await call("/two-factor/verify-totp", { code: await otp.hotp(step + 1) }, jar)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses a used code in settings, whether it was used there or at sign-in", async () => {
    const { userId, email, password, jar } = await enrolledUser();
    const signInCode = await currentCode(userId);
    expect((await call("/two-factor/verify-totp", { code: signInCode }, await challenge({ email, password }))).status).toBe(200);
    expect((await call("/two-factor/generate-backup-codes", { password, code: signInCode }, jar)).json.code).toBe("INVALID_CODE");

    const settingsCode = await currentCode(userId);
    expect((await call("/two-factor/generate-backup-codes", { password, code: settingsCode }, jar)).status).toBe(200);
    expect((await call("/two-factor/disable", { password, code: settingsCode }, jar)).json.code).toBe("INVALID_CODE");
    expect((await call("/two-factor/verify-totp", { code: settingsCode }, await challenge({ email, password }))).status).toBe(401);
  });

  it("does not spend a code that arrives without a valid challenge, and leaves a malformed one to the plugin", async () => {
    const { userId, email, password } = await enrolledUser();
    const code = await currentCode(userId);
    expect((await call("/two-factor/verify-totp", { code })).status).toBe(401);
    const jar = await challenge({ email, password });
    expect((await call("/two-factor/verify-totp", {}, jar)).status).toBe(400);
    expect((await call("/two-factor/verify-totp", { code }, jar)).status).toBe(200);
  });
});

describe("a code the sign-in never looked at", () => {
  it("stays usable after a challenge that is out of attempts", async () => {
    const { userId, email, password } = await enrolledUser();
    const spent = (await call("/sign-in/email", { email, password })).jar;
    for (let i = 0; i < 5; i++) await call("/two-factor/verify-totp", { code: "abcdef" }, spent);
    const code = await currentCode(userId);
    expect((await call("/two-factor/verify-totp", { code }, spent)).json.code).toBe("TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE");
    const fresh = await call("/sign-in/email", { email, password });
    expect((await call("/two-factor/verify-totp", { code }, fresh.jar)).status).toBe(200);
  });

  it("stays usable after a lock refused it", async () => {
    const { userId, email, password } = await enrolledUser();
    const { jar } = await call("/sign-in/email", { email, password });
    const code = await currentCode(userId);
    const lockUntil = (lockedUntil: Date | null) =>
      mockDatabase.update(schema.twoFactor).set({ lockedUntil }).where(eq(schema.twoFactor.userId, userId));
    await lockUntil(new Date(Date.now() + 60_000));
    expect((await call("/two-factor/verify-totp", { code }, jar)).status).toBe(429);
    await lockUntil(null);
    expect((await call("/two-factor/verify-totp", { code }, jar)).status).toBe(200);
  });

  it("a failed lock lookup stops an authenticator code but not a backup code", async () => {
    const { userId, email, password } = await enrolledUser();
    const { jar } = await call("/sign-in/email", { email, password });
    const code = await currentCode(userId);
    const [backup] = await backupCodes(userId);
    const select = mockDatabase.select.bind(mockDatabase) as (fields?: object) => unknown;
    const spy = jest.spyOn(mockDatabase, "select").mockImplementation(((fields?: object) => {
      if (fields && Object.keys(fields).join() === "lockedUntil") throw new Error("db down");
      return select(fields);
    }) as never);
    try {
      expect((await call("/two-factor/verify-totp", { code }, jar).catch(() => ({ status: 500 }))).status).toBe(500);
      expect((await call("/two-factor/verify-backup-code", { code: backup }, jar)).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("changing the second factor", () => {
  describe("a session the person is using to act as somebody else", () => {
    const password = "correct-horse-battery";
    const signedUp = async () => {
      const signUp = await call("/sign-up/email", { email: `${randomUUID()}@example.com`, password, name: "Ada" });
      return { userId: (signUp.json.user as { id: string }).id, jar: signUp.jar };
    };

    it.each<[string, () => Promise<{ userId: string; act: () => ReturnType<typeof call> }>]>([
      ["turning 2FA on", async () => {
        const { userId, jar } = await signedUp();
        await call("/two-factor/enable", { password }, jar);
        return { userId, act: async () => call("/two-factor/verify-totp", { code: await currentCode(userId) }, jar) };
      }],
      ["turning 2FA off", async () => {
        const { userId, jar } = await enrolledUser(password);
        return { userId, act: async () => call("/two-factor/disable", { password, code: await currentCode(userId) }, jar) };
      }],
      ["revoking all sessions", async () => {
        const { userId, jar } = await signedUp();
        return { userId, act: () => call("/revoke-sessions", {}, jar) };
      }],
      ["revoking other sessions, which keeps the current one", async () => {
        const { userId, jar } = await signedUp();
        return { userId, act: () => call("/revoke-other-sessions", {}, jar) };
      }],
      ["changing the password and signing out elsewhere", async () => {
        const { userId, jar } = await signedUp();
        return { userId, act: () => call("/change-password", { currentPassword: password, newPassword: "another-long-password-1", revokeOtherSessions: true }, jar) };
      }],
    ])("ends when %s", async (name, prepare) => {
      const { userId, act } = await prepare();
      const { userId: customerId } = await signedUp();
      await sessionJar(customerId, { impersonatedBy: userId });
      expect(await sessionsOf(customerId)).toHaveLength(2);
      expect((await act()).status).toBe(200);
      const left = await sessionsOf(customerId);
      expect(left).toHaveLength(1);
      expect(left[0].impersonatedBy).toBeNull(); // The other person stays signed in.
      expect(await sessionsOf(userId)).toHaveLength(name === "revoking all sessions" ? 0 : 1);
    });

    it("stays when a password change does not ask to sign out elsewhere, or fails", async () => {
      const { userId, jar } = await signedUp();
      const { userId: customerId } = await signedUp();
      await sessionJar(customerId, { impersonatedBy: userId });
      expect((await call("/change-password", { currentPassword: "wrong-password-1", newPassword: "another-long-password-1", revokeOtherSessions: true }, jar)).status).toBe(400);
      expect((await call("/change-password", { currentPassword: password, newPassword: "another-long-password-1" }, jar)).status).toBe(200);
      expect(await sessionsOf(customerId)).toHaveLength(2);
    });
  });

  it("turning 2FA off needs the password and a current code, then clears trusted devices and other sessions", async () => {
    const { userId, email, password, jar } = await enrolledUser();
    await mockDatabase.insert(schema.verification).values({
      identifier: `trust-device-${randomUUID()}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    // A second, fully signed-in session that must end.
    const other = await call("/sign-in/email", { email, password });
    await call("/two-factor/verify-totp", { code: await currentCode(userId) }, other.jar);

    expect((await call("/two-factor/disable", { password }, jar)).status).toBe(400);
    expect((await call("/two-factor/disable", { password, code: "123456" }, jar)).status).toBe(400);
    const off = await call("/two-factor/disable", { password, code: await currentCode(userId) }, jar);
    expect(off.status).toBe(200);

    const [user] = await mockDatabase.select().from(schema.user).where(eq(schema.user.id, userId));
    expect(user.twoFactorEnabled).toBe(false);
    expect(await sessionsOf(userId)).toHaveLength(1);
    const trust = await mockDatabase.select().from(schema.verification).where(like(schema.verification.identifier, "trust-device-%"));
    expect(trust.filter((t) => t.value === userId)).toHaveLength(0);
    await new Promise((r) => setImmediate(r));
    expect(sentEmails.map((e) => e.subject)).toContain("[Supercheck] Two-factor authentication turned off");
  });

  it("a user without a password needs a recent sign-in to change the factor", async () => {
    const [user] = await mockDatabase
      .insert(schema.user)
      .values({ name: "Social", email: `${randomUUID()}@example.com`, emailVerified: true })
      .returning();
    const jarFor = (ageMs: number) => sessionJar(user.id, { ageMs });
    const stale = await call("/two-factor/enable", {}, await jarFor(20 * 60_000));
    expect(stale.status).toBe(403);
    expect(stale.json.code).toBe("SESSION_NOT_FRESH");
    expect((await call("/two-factor/enable", {}, await jarFor(60_000))).status).toBe(200);
  });

  it("an impersonating admin cannot see or change the user's second factor", async () => {
    const { userId, password } = await enrolledUser();
    const [admin] = await mockDatabase.insert(schema.user).values({ name: "Admin", email: `${randomUUID()}@example.com` }).returning();
    const jar = await sessionJar(userId, { impersonatedBy: admin.id });
    expect((await call("/two-factor/get-totp-uri", { password }, jar)).status).toBe(403);
    expect((await call("/two-factor/disable", { password, code: await currentCode(userId) }, jar)).status).toBe(403);
  });

  it("a support reset removes the factor, trusted devices and every session", async () => {
    const { userId, email, password } = await enrolledUser();
    await mockDatabase.insert(schema.verification).values({
      identifier: `trust-device-${randomUUID()}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await resetTwoFactor(userId)).toBe(true);
    expect(await sessionsOf(userId)).toHaveLength(0);
    expect(await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId))).toHaveLength(0);
    const trust = await mockDatabase.select().from(schema.verification).where(eq(schema.verification.value, userId));
    expect(trust).toHaveLength(0);
    const signIn = await call("/sign-in/email", { email, password });
    expect(hasSession(signIn.jar)).toBe(true);
    expect(await resetTwoFactor(userId)).toBe(false);
  });

  it("never reveals the secret after setup, and new backup codes need a current code", async () => {
    const { userId, password, jar } = await enrolledUser();
    expect((await call("/two-factor/get-totp-uri", { password }, jar)).status).toBe(403);
    expect((await call("/two-factor/generate-backup-codes", { password }, jar)).status).toBe(400);
    const fresh = await call("/two-factor/generate-backup-codes", { password, code: await currentCode(userId) }, jar);
    expect(fresh.status).toBe(200);
    expect(fresh.json.backupCodes).toHaveLength(10);
  });

  it("a backup code used in settings is spent, like at sign-in", async () => {
    const { userId, password, jar } = await enrolledUser();
    const [code] = await backupCodes(userId);
    // Two parallel requests with one code: only one may use it.
    const results = await Promise.all([1, 2].map(() => call("/two-factor/generate-backup-codes", { password, code }, jar)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await backupCodes(userId)).not.toContain(code);
    expect((await call("/two-factor/disable", { password, code }, jar)).json.code).toBe("INVALID_CODE");
  });

  it("checks the password before the code, and locks after 10 wrong codes", async () => {
    const { userId, password, jar } = await enrolledUser();
    const wrongPassword = await call("/two-factor/disable", { password: "nope-nope-nope", code: await currentCode(userId) }, jar);
    expect(wrongPassword.json.code).toBe("INVALID_PASSWORD"); // A right code is never confirmed without the password.
    for (let i = 0; i < 10; i++) {
      expect((await call("/two-factor/disable", { password, code: "abcde-fghij" }, jar)).json.code).toBe("INVALID_CODE");
    }
    const locked = await call("/two-factor/disable", { password, code: await currentCode(userId) }, jar);
    expect(locked.status).toBe(429);
    const [user] = await mockDatabase.select().from(schema.user).where(eq(schema.user.id, userId));
    expect(user.twoFactorEnabled).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(sentEmails.filter((e) => e.subject === "[Supercheck] Too many wrong two-factor codes")).toHaveLength(1);
  });

  it("emails the account holder once when wrong sign-in codes lock the factor", async () => {
    const { userId, email, password } = await enrolledUser();
    sentEmails.length = 0;
    // A challenge allows 5 tries, so 10 wrong codes take two sign-ins; the lock counts across them.
    const wrongCodes = async (n: number) => {
      const signIn = await call("/sign-in/email", { email, password });
      expect(signIn.json.twoFactorRedirect).toBe(true);
      for (let i = 0; i < n; i++) await call("/two-factor/verify-totp", { code: "000000" }, signIn.jar);
      return signIn.jar;
    };
    await wrongCodes(5);
    await new Promise((r) => setImmediate(r));
    expect(sentEmails).toEqual([]); // Not locked yet.
    await wrongCodes(5);
    const [row] = await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId));
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect((await call("/two-factor/verify-totp", { code: await currentCode(userId) }, await wrongCodes(0))).status).toBe(429);
    await new Promise((r) => setImmediate(r));
    expect(sentEmails).toEqual([{ to: email, subject: "[Supercheck] Too many wrong two-factor codes" }]);
  });

  it("a factor re-enrolled after a reset gets its own lock notice", async () => {
    const { userId, email, password } = await enrolledUser();
    const lockBySignIn = async () => {
      for (let round = 0; round < 2; round++) {
        const signIn = await call("/sign-in/email", { email, password });
        for (let i = 0; i < 5; i++) await call("/two-factor/verify-totp", { code: "000000" }, signIn.jar);
      }
      await new Promise((r) => setImmediate(r));
    };
    sentEmails.length = 0;
    await lockBySignIn();
    expect(sentEmails).toHaveLength(1);
    // Support resets the locked factor and the user enrolls again well within the old lock's 15 minutes.
    expect(await resetTwoFactor(userId)).toBe(true);
    const jar = await sessionJar(userId);
    expect((await call("/two-factor/enable", { password }, jar)).status).toBe(200);
    expect((await call("/two-factor/verify-totp", { code: await currentCode(userId) }, jar)).status).toBe(200);
    sentEmails.length = 0;
    await lockBySignIn();
    expect(sentEmails).toEqual([{ to: email, subject: "[Supercheck] Too many wrong two-factor codes" }]);
  });

  it("parallel wrong sign-in codes that lock the factor send one notice", async () => {
    const { userId, email, password } = await enrolledUser();
    const challenge = async () => (await call("/sign-in/email", { email, password })).jar;
    const first = await challenge();
    for (let i = 0; i < 5; i++) await call("/two-factor/verify-totp", { code: "000000" }, first);
    const second = await challenge();
    for (let i = 0; i < 4; i++) await call("/two-factor/verify-totp", { code: "000000" }, second);
    await new Promise((r) => setImmediate(r));
    sentEmails.length = 0;
    // The 10th wrong code arrives with parallel ones on fresh challenges: each sees the lock land, only one may notify.
    const jars = [second, ...(await Promise.all([1, 2, 3, 4].map(challenge)))];
    await Promise.all(jars.map((jar) => call("/two-factor/verify-totp", { code: "000000" }, jar)));
    const [row] = await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId));
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    await new Promise((r) => setImmediate(r));
    expect(sentEmails).toEqual([{ to: email, subject: "[Supercheck] Too many wrong two-factor codes" }]);
  });



  it("a lock that has run out starts a fresh count instead of locking again", async () => {
    const { userId, password, jar } = await enrolledUser();
    // The plugin's sign-in lock leaves the count at the limit.
    await mockDatabase.update(schema.twoFactor).set({ failedVerificationCount: 10, lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.twoFactor.userId, userId));
    const fresh = await call("/two-factor/generate-backup-codes", { password, code: await currentCode(userId) }, jar);
    expect(fresh.status).toBe(200);
  });

  it("parallel wrong codes cannot guess past the limit", async () => {
    const { userId, password, jar } = await enrolledUser();
    const results = await Promise.all(
      Array.from({ length: 16 }, () => call("/two-factor/disable", { password, code: "abcde-fghij" }, jar)),
    );
    const judged = results.filter((r) => r.json.code === "INVALID_CODE").length;
    expect(judged).toBeLessThanOrEqual(10);
    expect(results.filter((r) => r.status === 429).length).toBe(16 - judged);
    const [row] = await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId));
    expect(row.lockedUntil).not.toBeNull();
  });

  it("a signed-in user with 2FA on cannot check codes on the sign-in endpoints", async () => {
    const { userId, jar } = await enrolledUser();
    expect((await call("/two-factor/verify-totp", { code: await currentCode(userId) }, jar)).status).toBe(403);
    const [backup] = await backupCodes(userId);
    expect((await call("/two-factor/verify-backup-code", { code: backup }, jar)).status).toBe(403);
    // Neither call consumed anything: the backup code still works for a real sign-in challenge.
    expect(await backupCodes(userId)).toContain(backup);
  });

  it("turning 2FA on ends devices trusted under an earlier factor", async () => {
    const email = `${randomUUID()}@example.com`;
    const password = "correct-horse-battery";
    const signUp = await call("/sign-up/email", { email, password, name: "Ada" });
    const userId = (signUp.json.user as { id: string }).id;
    await mockDatabase.insert(schema.verification).values({
      identifier: `trust-device-${randomUUID()}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await call("/two-factor/enable", { password }, signUp.jar)).status).toBe(200);
    expect((await call("/two-factor/verify-totp", { code: await currentCode(userId) }, signUp.jar)).status).toBe(200);
    const left = await mockDatabase.select().from(schema.verification).where(eq(schema.verification.value, userId));
    expect(left.filter((v) => v.identifier.startsWith("trust-device-"))).toHaveLength(0);
  });

  it("changing the password ends trusted devices", async () => {
    const { userId, password, jar } = await enrolledUser();
    await mockDatabase.insert(schema.verification).values({
      identifier: `trust-device-${randomUUID()}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const changed = await call("/change-password", { currentPassword: password, newPassword: "another-long-password-1" }, jar);
    expect(changed.status).toBe(200);
    const left = await mockDatabase.select().from(schema.verification).where(eq(schema.verification.value, userId));
    expect(left.filter((v) => v.identifier.startsWith("trust-device-"))).toHaveLength(0);
  });

  it("a reset of an unfinished setup reports nothing to reset and keeps the user signed in", async () => {
    const password = "correct-horse-battery";
    const signUp = await call("/sign-up/email", { email: `${randomUUID()}@example.com`, password, name: "Half" });
    const userId = (signUp.json.user as { id: string }).id;
    await call("/two-factor/enable", { password }, signUp.jar);
    expect(await resetTwoFactor(userId)).toBe(false);
    expect(await sessionsOf(userId)).toHaveLength(1);
    expect(await mockDatabase.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, userId))).toHaveLength(0);
  });
});
