import { timingSafeEqual } from "node:crypto";
import { safeErrorFields } from "@/lib/log-safe-error";
import { APIError, getSessionFromCtx, isAPIError } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { and, eq, isNull, like, ne, lt, lte, or, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { session as sessionTable, twoFactor as twoFactorTable, user as userTable, verification } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { EmailService } from "@/lib/email-service";
import { renderTwoFactorChangeEmail, type TwoFactorChange } from "@/lib/email-renderer";
import type { AuthHookContext } from "@/lib/security/login-lockout-hooks";
import { getRedisConnection } from "@/lib/queue";
import { TWO_FACTOR_COOKIE } from "./two-factor-gate";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { sessionsHeldBy } from "@/lib/security/user-sessions";

/** Endpoints that change or reveal the second factor. Each needs proof the account holder is present. */
const SENSITIVE_PATHS = new Set([
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/generate-backup-codes",
  "/two-factor/get-totp-uri",
]);
/** A user without a password proves presence with a recent sign-in instead (OWASP: re-authenticate first). */
export const FRESH_SESSION_MS = 10 * 60 * 1000;

type SessionUser = { id: string; email: string; name?: string | null; twoFactorEnabled?: boolean | null };
/** Enrolment is the first successful verify-totp of a signed-in user who has no second factor yet. */
const enrolling = new WeakMap<object, SessionUser>();
/** A sign-in challenge: whose factor it checks, and whether that factor was already locked before this request. */
const challenges = new WeakMap<object, { userId: string; wasLocked: boolean }>();

async function isLocked(userId: string): Promise<boolean> {
  const [row] = await db.select({ lockedUntil: twoFactorTable.lockedUntil }).from(twoFactorTable).where(eq(twoFactorTable.userId, userId)).limit(1);
  return !!row?.lockedUntil && row.lockedUntil.getTime() > Date.now();
}

/**
 * One notice per lock: parallel requests, or both lock paths at once, race to claim the factor's key, and only the
 * winner sends. The key lives as long as the lock (parallel requests each push lockedUntil a little, so it is not the key; a factor re-enrolled after a reset has a new row, so a new key). If Redis is down the notice still goes out, since a duplicate email beats a missing one.
 */
async function claimLockNotice(userId: string): Promise<boolean> {
  const [row] = await db.select({ id: twoFactorTable.id, lockedUntil: twoFactorTable.lockedUntil }).from(twoFactorTable).where(eq(twoFactorTable.userId, userId)).limit(1);
  const until = row?.lockedUntil?.getTime() ?? 0;
  if (until <= Date.now()) return false;
  try {
    const redis = await getRedisConnection();
    const claimed = await withRedisDeadline(redis, () =>
      redis.set(`supercheck:2fa-lock-notice:${userId}:${row.id}`, "1", "PX", until - Date.now(), "NX"),
    );
    return claimed === "OK";
  } catch {
    return true;
  }
}

/** Wrong codes locked the factor: tell the account holder, since whoever guessed already passed the first sign-in step. */
async function notifyLocked(userId: string, source: "sign_in" | "settings"): Promise<void> {
  if (!(await claimLockNotice(userId))) return;
  const [u] = await db.select({ id: userTable.id, email: userTable.email, name: userTable.name }).from(userTable).where(eq(userTable.id, userId)).limit(1);
  if (u) await recordTwoFactorChange(u, "locked", { source });
}

async function hasPassword(ctx: AuthHookContext, userId: string): Promise<boolean> {
  const accounts = await ctx.context.internalAdapter.findAccounts(userId);
  return accounts.some((account) => account.providerId === "credential" && !!account.password);
}

const MAX_CODE_FAILURES = 10;
const CODE_LOCKOUT_MS = 15 * 60 * 1000;

function lockedError() {
  return new APIError("TOO_MANY_REQUESTS", { message: "Too many wrong codes. Try again in 15 minutes.", code: "ACCOUNT_TEMPORARILY_LOCKED" });
}

const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;

/**
 * Accepts an authenticator code once. Finds the 30-second step the code belongs to, in the plugin's own window of one
 * step either side, and records it with one atomic update, so of two uses (parallel ones too) only the first wins.
 * That step and every earlier one are refused from then on.
 */
async function claimTotpCode(ctx: AuthHookContext, factor: { id: string; secret: string }, code: string): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) return false;
  const otp = createOTP(await symmetricDecrypt({ key: ctx.context.secretConfig, data: factor.secret }), { period: TOTP_PERIOD_SECONDS, digits: TOTP_DIGITS });
  const current = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS);
  let step: number | null = null;
  // Keeps the latest match, so a code that happens to repeat within the window cannot be used again.
  for (const candidate of [current - 1, current, current + 1]) {
    if (timingSafeEqual(Buffer.from(await otp.hotp(candidate)), Buffer.from(code))) step = candidate;
  }
  if (step === null) return false;
  const t = twoFactorTable;
  const claimed = await db
    .update(t)
    .set({ lastTotpStep: step })
    .where(and(eq(t.id, factor.id), or(isNull(t.lastTotpStep), lt(t.lastTotpStep, step))))
    .returning({ id: t.id });
  return claimed.length === 1;
}

/** Wrong codes the plugin allows per sign-in challenge, and where it counts them. */
const CHALLENGE_ATTEMPTS = 5;
async function attemptsSpent(ctx: AuthHookContext, challengeId: string): Promise<boolean> {
  const row = await ctx.context.internalAdapter.findVerificationValue(`2fa-attempts-${challengeId}`);
  return Number(row?.value) >= CHALLENGE_ATTEMPTS;
}

/**
 * The plugin checks the code itself in verify-totp but would accept it again. Claim it first, and blank any code that
 * is wrong or already used: the plugin then refuses it like every wrong code, under the same attempt limit and lockout,
 * and the answer never tells that a used code was right. Errors propagate, so an unclaimed code is never accepted.
 * `refused`: the plugin will turn this attempt down before it looks at the code, so the code stays unused.
 */
async function claimSubmittedTotpCode(ctx: AuthHookContext, userId: string, refused: boolean): Promise<void> {
  const body = ctx.body as Record<string, unknown> | undefined;
  if (typeof body?.code !== "string") return; // The plugin's own validation answers.
  if (refused) {
    body.code = "";
    return;
  }
  const [factor] = await db.select({ id: twoFactorTable.id, secret: twoFactorTable.secret }).from(twoFactorTable).where(eq(twoFactorTable.userId, userId)).limit(1);
  if (!factor || !(await claimTotpCode(ctx, factor, body.code))) body.code = "";
}

/**
 * The current authenticator code or an unused backup code, under the same columns and limit as the plugin's sign-in
 * lockout: 10 failures lock for 15 minutes. Each check first reserves an attempt with one atomic update, so parallel
 * requests cannot share a slot and guess past the limit.
 */
async function verifyCurrentFactor(ctx: AuthHookContext, userId: string, code: string): Promise<boolean> {
  const t = twoFactorTable;
  const now = new Date();
  const [slot] = await db
    .update(t)
    // An expired lock starts a fresh count: the plugin leaves the count at the limit when it locks.
    .set({
      failedVerificationCount: sql`CASE WHEN ${t.lockedUntil} IS NOT NULL THEN 1 ELSE COALESCE(${t.failedVerificationCount}, 0) + 1 END`,
      lockedUntil: null,
    })
    .where(and(eq(t.userId, userId), or(isNull(t.lockedUntil), lte(t.lockedUntil, now))))
    .returning({ id: t.id, secret: t.secret, backupCodes: t.backupCodes, attempts: t.failedVerificationCount });
  if (!slot) {
    const [row] = await db.select({ id: t.id }).from(t).where(eq(t.userId, userId)).limit(1);
    if (row) throw lockedError();
    return false;
  }
  const lock = () =>
    db.update(t).set({ failedVerificationCount: 0, lockedUntil: new Date(Date.now() + CODE_LOCKOUT_MS) }).where(eq(t.id, slot.id));
  // Parallel requests past the limit are refused before their code is looked at.
  if ((slot.attempts ?? 0) > MAX_CODE_FAILURES) {
    await lock();
    throw lockedError();
  }
  const key = ctx.context.secretConfig;
  let ok = await claimTotpCode(ctx, slot, code);
  if (!ok) {
    try {
      const codes = JSON.parse(await symmetricDecrypt({ key, data: slot.backupCodes })) as unknown;
      if (Array.isArray(codes) && codes.includes(code)) {
        // A backup code works once, here too. Compare-and-swap: of two parallel uses, only one removes it.
        const rest = await symmetricEncrypt({ key, data: JSON.stringify(codes.filter((c) => c !== code)) });
        const used = await db.update(t).set({ backupCodes: rest }).where(and(eq(t.id, slot.id), eq(t.backupCodes, slot.backupCodes))).returning({ id: t.id });
        ok = used.length === 1;
      }
    } catch {
      ok = false;
    }
  }
  if (ok) await db.update(t).set({ failedVerificationCount: 0 }).where(eq(t.id, slot.id));
  else if ((slot.attempts ?? 0) >= MAX_CODE_FAILURES) {
    await lock();
    await bestEffort("lock notice", () => notifyLocked(userId, "settings"));
  }
  return ok;
}

/** The plugin's own password check, run first so a code is never judged for a caller without the password. */
async function assertPassword(ctx: AuthHookContext, userId: string): Promise<void> {
  const password = ((ctx.body ?? {}) as Record<string, unknown>).password;
  const account = await ctx.context.internalAdapter.findCredentialAccount(userId);
  const valid =
    typeof password === "string" &&
    password.length <= ctx.context.password.config.maxPasswordLength &&
    !!account?.password &&
    (await ctx.context.password.verify({ hash: account.password, password }));
  if (!valid) throw new APIError("BAD_REQUEST", { message: "Invalid password", code: "INVALID_PASSWORD" });
}

/**
 * Before-hook rules around Better Auth's twoFactor plugin:
 * - ID-token social sign-in is refused: the app never uses it, and it would create a session with no second factor.
 * - Changing or revealing the factor needs a password (the plugin checks it) or, for a user without one, a sign-in
 *   in the last 10 minutes.
 * - Turning 2FA off or replacing the backup codes also needs a current code, checked after the password and under
 *   the plugin's lockout; the secret is never revealed again after setup.
 * - An authenticator code is accepted once, whether it was used to turn 2FA on, to sign in or in settings.
 */
export async function twoFactorBefore(ctx: AuthHookContext): Promise<void> {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  if (ctx.path === "/sign-in/social" && body.idToken) {
    throw new APIError("BAD_REQUEST", { message: "Sign in with the provider's button instead" });
  }
  if (!ctx.path.startsWith("/two-factor/")) return;
  const session = await getSessionFromCtx(ctx);
  // An impersonating admin must not see or change the user's second factor.
  if (session?.session.impersonatedBy) {
    throw new APIError("FORBIDDEN", { message: "Not allowed while impersonating" });
  }
  if (ctx.path === "/two-factor/verify-totp" || ctx.path === "/two-factor/verify-backup-code") {
    // The plugin applies its lockout only to sign-in challenges (no session). A signed-in user with 2FA on has no
    // reason to check a code here, and allowing it would give a stolen session unlimited guesses.
    if (session?.user.twoFactorEnabled) {
      throw new APIError("FORBIDDEN", { message: "Two-factor authentication is already on", code: "TWO_FACTOR_ALREADY_ENABLED" });
    }
    let userId = session?.user.id;
    if (session && ctx.path === "/two-factor/verify-totp") enrolling.set(ctx.context, session.user as SessionUser);
    let refused = false;
    if (!session) {
      try {
        const identifier = await ctx.getSignedCookie(ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name, ctx.context.secret);
        const challenge = identifier ? await ctx.context.internalAdapter.findVerificationValue(identifier) : null;
        if (challenge?.value) {
          userId = challenge.value;
          const wasLocked = await isLocked(userId);
          challenges.set(ctx.context, { userId, wasLocked });
          refused = wasLocked || (await attemptsSpent(ctx, identifier as string));
        }
      } catch (error) {
        // A backup code needs this only for the lock notice. An authenticator code that cannot be claimed must fail.
        if (ctx.path === "/two-factor/verify-totp") throw error;
      }
    }
    if (userId && ctx.path === "/two-factor/verify-totp") await claimSubmittedTotpCode(ctx, userId, refused);
    return;
  }
  if (!SENSITIVE_PATHS.has(ctx.path) || !session) return; // Without a session the endpoint answers 401 itself.
  // The secret is shown once, at setup. Revealing it later would let anyone with the password copy the factor.
  if (ctx.path === "/two-factor/get-totp-uri" && session.user.twoFactorEnabled) {
    throw new APIError("FORBIDDEN", { message: "Set up two-factor authentication again to get a new QR code" });
  }
  const passwordUser = await hasPassword(ctx, session.user.id);
  if (!passwordUser) {
    const signedInAt = new Date(session.session.createdAt).getTime();
    if (Date.now() - signedInAt > FRESH_SESSION_MS) {
      throw new APIError("FORBIDDEN", { message: "Sign in again to continue", code: "SESSION_NOT_FRESH" });
    }
  }
  // Turning the factor off or replacing the backup codes also needs a current code, so a stolen session plus the
  // password cannot remove or take over the factor.
  if (session.user.twoFactorEnabled && (ctx.path === "/two-factor/disable" || ctx.path === "/two-factor/generate-backup-codes")) {
    if (passwordUser) await assertPassword(ctx, session.user.id);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!code || !(await verifyCurrentFactor(ctx, session.user.id, code))) {
      throw new APIError("BAD_REQUEST", { message: "Enter a current authenticator or backup code", code: "INVALID_CODE" });
    }
  }
}

/** Ends every other session of the user, keeping the one the request just created (enable and disable rotate it). */
async function revokeOtherSessions(ctx: AuthHookContext, userId: string): Promise<void> {
  const keep = ctx.context.newSession?.session.token;
  if (!keep) return; // No rotated session to keep: never sign the user out of the one they are using.
  // Through the adapter first: its hooks tell connected OAuth clients that the session ended.
  const sessions = await ctx.context.internalAdapter.listSessions(userId);
  await Promise.all(sessions.filter((s) => s.token !== keep).map((s) => ctx.context.internalAdapter.deleteSession(s.token)));
  await sweepSessions(userId, keep);
}

/**
 * Better Auth finds sessions by user, which misses one the person is using to act as somebody else. A single statement
 * covers both kinds, so a session that stops acting as somebody else meanwhile cannot fall between two.
 */
async function sweepSessions(userId: string, keep?: string): Promise<void> {
  await db.delete(sessionTable).where(and(sessionsHeldBy(userId), keep ? ne(sessionTable.token, keep) : undefined));
}

/** Better Auth endpoints that end the caller's own sessions. */
function endsOwnSessions(ctx: AuthHookContext): boolean {
  if (ctx.path === "/revoke-sessions" || ctx.path === "/revoke-other-sessions") return true;
  return ctx.path === "/change-password" && (ctx.body as { revokeOtherSessions?: unknown } | undefined)?.revokeOtherSessions === true;
}

/** Trusted-device rows skip the second factor for 30 days; remove them whenever the factor or password changes. */
export async function revokeTrustedDevices(userId: string, executor: Pick<typeof db, "delete"> = db): Promise<void> {
  await executor
    .delete(verification)
    .where(and(eq(verification.value, userId), or(like(verification.identifier, "trust-device-%"), like(verification.identifier, "2fa-%"))));
}

/**
 * Support reset for a user who lost their authenticator and backup codes, after support has verified who they are.
 * Treats the account as possibly compromised: removes the factor, trusted devices and every session in one
 * transaction. The caller then revokes CLI tokens and connected apps like a password reset does.
 * Returns false when the user had no second factor.
 */
export async function resetTwoFactor(userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.delete(twoFactorTable).where(eq(twoFactorTable.userId, userId));
    const [updated] = await tx
      .update(userTable)
      .set({ twoFactorEnabled: false, updatedAt: new Date() })
      .where(and(eq(userTable.id, userId), eq(userTable.twoFactorEnabled, true)))
      .returning({ id: userTable.id });
    // An unfinished setup leaves a row but no factor: remove it, and report that there was nothing to reset.
    if (!updated) return false;
    await revokeTrustedDevices(userId, tx);
    await tx.delete(sessionTable).where(sessionsHeldBy(userId));
    return true;
  });
}

/** Audit and notify. Best effort: the change already happened, so a failed email or audit write must not fail the request. */
export async function recordTwoFactorChange(
  user: { id: string; email: string; name?: string | null },
  change: TwoFactorChange,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await logAuditEvent({ userId: user.id, action: `two_factor_${change}`, resource: "authentication", success: true, metadata });
  // Off the request path, like the password-reset email: the change is done whether or not the email goes out.
  void sendTwoFactorChangeEmail(user, change);
}

async function sendTwoFactorChangeEmail(user: { email: string }, change: TwoFactorChange): Promise<void> {
  try {
    const origin = (process.env.NEXT_PUBLIC_APP_URL || process.env.BETTER_AUTH_URL || "").replace(/\/+$/, "");
    const content = await renderTwoFactorChangeEmail({ change, userEmail: user.email, resetUrl: `${origin}/forgot-password` });
    const result = await EmailService.getInstance().sendEmail({ to: user.email, subject: content.subject, text: content.text, html: content.html });
    if (!result.success) console.error("Failed to send two-factor change email:", safeErrorFields(result.error));
    else if (result.skipped) console.warn("Two-factor change email skipped: recipient domain does not accept email");
  } catch (error) {
    console.error("Failed to send two-factor change email:", error);
  }
}

/**
 * The factor change already happened; a failed cleanup step is logged, never turned into an error response.
 * Revoking sessions and trusted devices is retried, since the docs promise it.
 */
async function bestEffort(step: string, work: () => Promise<void>, attempts = 1): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        continue;
      }
      console.error(`Two-factor ${step} failed:`, error instanceof Error ? error.name : "unknown error");
      return;
    }
  }
}
const REVOKE_ATTEMPTS = 3;

export async function twoFactorAfter(ctx: AuthHookContext): Promise<void> {
  const failed = isAPIError(ctx.context.returned);
  const enrollingUser = enrolling.get(ctx.context);
  enrolling.delete(ctx.context);
  const challenge = challenges.get(ctx.context);
  challenges.delete(ctx.context);
  if (failed) {
    // The plugin locks after its 10th wrong sign-in code; notifyLocked sends only if this request finds a fresh lock.
    if (challenge && !challenge.wasLocked) {
      await bestEffort("lock notice", () => notifyLocked(challenge.userId, "sign_in"));
    }
    return;
  }

  if (endsOwnSessions(ctx)) {
    const current = ctx.context.newSession ?? (await getSessionFromCtx(ctx).catch(() => null));
    const keep = ctx.path === "/revoke-sessions" ? undefined : current?.session.token;
    if (current) await bestEffort("session cleanup", () => sweepSessions(current.user.id, keep), REVOKE_ATTEMPTS);
  }
  if (ctx.path === "/change-password") {
    const user = ctx.context.newSession?.user ?? (await getSessionFromCtx(ctx).catch(() => null))?.user;
    if (user) await bestEffort("trusted-device cleanup", () => revokeTrustedDevices(user.id), REVOKE_ATTEMPTS);
    return;
  }
  if (ctx.path === "/two-factor/verify-totp" && enrollingUser) {
    await bestEffort("session cleanup", () => revokeOtherSessions(ctx, enrollingUser.id), REVOKE_ATTEMPTS);
    // A device trusted under an earlier factor must not skip the new one.
    await bestEffort("trusted-device cleanup", () => revokeTrustedDevices(enrollingUser.id), REVOKE_ATTEMPTS);
    await bestEffort("audit", () => recordTwoFactorChange(enrollingUser, "enabled"));
    return;
  }
  if (ctx.path !== "/two-factor/disable" && ctx.path !== "/two-factor/generate-backup-codes") return;
  const user = (ctx.context.newSession?.user ?? (await getSessionFromCtx(ctx).catch(() => null))?.user) as SessionUser | undefined;
  if (!user) return;
  if (ctx.path === "/two-factor/disable") {
    await bestEffort("session cleanup", () => revokeOtherSessions(ctx, user.id), REVOKE_ATTEMPTS);
    await bestEffort("trusted-device cleanup", () => revokeTrustedDevices(user.id), REVOKE_ATTEMPTS);
    await bestEffort("audit", () => recordTwoFactorChange(user, "disabled"));
  } else {
    await bestEffort("audit", () => recordTwoFactorChange(user, "backup_codes"));
  }
}

/**
 * Paths allowed to create a session for a user with 2FA on. Everything else fails closed, so a sign-in route added by
 * a future Better Auth version or plugin cannot skip the second factor.
 * - The verify endpoints are the second factor; enable and disable rotate an already verified session.
 * - /sign-in/email and /callback/:id create the session, then their gates delete it and start the challenge.
 */
const SESSION_PATHS_FOR_TWO_FACTOR_USERS = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/enable",
  "/two-factor/disable",
  "/sign-in/email",
  "/callback/:id",
]);

/**
 * `databaseHooks.session.create.before`: refuse a session for a 2FA user unless the path is known to handle the second
 * factor, or the request already holds a session of that same user (password change rotates it). `/verify-email` is not allowed, so revisit change-email before enabling it.
 */
export async function allowSessionForTwoFactorUser(
  session: { userId: string },
  ctx: AuthHookContext | null | undefined,
): Promise<boolean> {
  if (!ctx) return true; // Server-internal creation with no request.
  if (SESSION_PATHS_FOR_TWO_FACTOR_USERS.has(ctx.path)) return true;
  const user = await ctx.context.internalAdapter.findUserById(session.userId);
  if (!(user as SessionUser | null)?.twoFactorEnabled) return true;
  const current = await getSessionFromCtx(ctx).catch(() => null);
  return current?.user.id === session.userId;
}
