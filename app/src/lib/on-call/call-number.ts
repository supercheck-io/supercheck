/** The number someone can be phoned on. Callers pass the id of the signed-in person, never one from a request. */
import { randomInt } from "node:crypto";
import { and, asc, desc, eq, isNull, ne, sql } from "drizzle-orm";

import { member, onCallCalls, onCallPhoneNumbers } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { decryptJson, encryptJson } from "@/lib/security/secret-crypto";
import { db } from "@/utils/db";

import { confirmCall, testCall } from "./call-text";
import { listResponders } from "./people";
import { callsConfigured, CallNotStarted } from "./phone-provider";
import { monthlyCallLimit } from "./plan";
import { BUSY, keyedHash, placeCall, type CallRefusal, type CallRequest } from "./start-call";

/** Longer than any call. */
const KEY_MINUTES = 5;

/**
 * Country codes with ordinary phone numbers. Anything else is refused: satellite, premium, shared-cost and other
 * international services (870, 881 to 883, 979 and so on), and countries nobody has asked for yet.
 * shortcut: only the well-known premium ranges inside them are refused, and page calls are bounded by the calls of the month alone; also block high-risk numbers at the provider, and add ranges here if they are misused.
 */
const COUNTRIES = new Set(("1 20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 54 55 56 57 60 61 62 63 64 65 66 81 82 84 86 90 91 92 94 "
  + "212 233 234 254 255 256 351 352 353 354 356 357 358 359 370 371 372 380 381 385 386 387 389 420 421 502 503 505 506 507 591 593 595 598 852 853 855 880 886 "
  + "961 962 965 966 968 971 972 973 974 977 994 995 998").split(" "));
/** Area codes of +1 outside the US and Canada, and its premium numbers: calls there cost many times more. */
const NOT_NORTH_AMERICA = /^1(?:242|246|264|268|284|345|441|473|649|658|664|721|758|767|784|809|829|849|868|869|876|500|700|900|976|[01]\d\d)/;
/** Premium, shared-cost and personal numbers, which cost many times more or pay the person called. */
const PREMIUM = /^(?:31(?:90|84|87)|3290|338|34(?:80[367]|90[57])|39(?:89|199)|4190|439(?:0|3)|44(?:70|84|87|9)|46(?:900|939|944)|4870|49(?:137|180|700|900)|61190|64900|358(?:600|700)|37190)/;

/** The number in international format, or null. */
export function parsePhoneNumber(raw: string): string | null {
  // "+49 (0)30": the zero is only for calls inside the country.
  const number = raw.trim().replace(/^00/, "+").replace("(0)", "").replace(/[\s().\-/]/g, "");
  const digits = /^\+([1-9]\d{7,14})$/.exec(number)?.[1];
  // No country code is the start of another, so at most one of the three matches.
  if (!digits || ![1, 2, 3].some((length) => COUNTRIES.has(digits.slice(0, length))) || PREMIUM.test(digits)) return null;
  return digits[0] === "1" && (digits.length !== 11 || NOT_NORTH_AMERICA.test(digits)) ? null : number;
}

export type CallNumberView = { /** They can be on call in an organization whose plan has phone calls. */ available: boolean; number: { lastDigits: string; verified: boolean; /** The call that asks for the key and is still going on. */ calling: string | null } | null };
export type CallNumberResult = { ok: true; /** The call, and the key to press in it. Only for the screen of the person who asked for it. */ call?: string; key?: string } | { ok: false; status: 400 | 403 | 409 | 429 | 502; error: string };
const fail = (status: 400 | 403 | 409 | 429 | 502, error: string): CallNumberResult => ({ ok: false, status, error });

/** Organizations in which this person can be on call and whose plan has phone calls, the first one they joined first. */
async function organizationsWithCalls(userId: string): Promise<string[]> {
  if (!callsConfigured()) return [];
  const rows = await db.select({ id: member.organizationId }).from(member).where(and(eq(member.userId, userId), notInPendingOrganization(member.organizationId))).orderBy(asc(member.createdAt), asc(member.id));
  const found: string[] = [];
  for (const { id } of rows) if ((await monthlyCallLimit(id)) !== 0 && (await listResponders(id, [userId])).length) found.push(id);
  return found;
}

/** Null when this installation makes no phone calls. */
export async function getCallNumber(userId: string): Promise<CallNumberView | null> {
  if (!callsConfigured()) return null;
  const [[row], organizations] = await Promise.all([
    db.select({
      lastDigits: onCallPhoneNumbers.lastDigits, verifiedAt: onCallPhoneNumbers.verifiedAt,
      calling: sql<string | null>`(SELECT c.id FROM on_call_calls c WHERE c.user_id = ${userId}::uuid AND c.kind = 'verify' AND NOT c.refused AND c.ended_at IS NULL AND c.started_at > now() - ${BUSY} ORDER BY c.started_at DESC LIMIT 1)`,
    }).from(onCallPhoneNumbers).where(eq(onCallPhoneNumbers.userId, userId)).limit(1),
    organizationsWithCalls(userId),
  ]);
  return { available: organizations.length > 0, number: row ? { lastDigits: row.lastDigits, verified: row.verifiedAt !== null, calling: row.verifiedAt === null ? row.calling : null } : null };
}

const NO_PLAN = "Phone calls are not part of your organization's plan, or you cannot be on call there.";
const REFUSED: Record<CallRefusal, [403 | 409 | 429, string]> = {
  plan: [403, NO_PLAN], limit: [409, "Your organization has used all its confirmation and test calls for this month."],
  often: [429, "Too many calls. Try again later."], busy: [409, "A call cannot be made right now. Try again in a moment."], not_needed: [409, "This call is not needed any more."],
};

/** A newer confirmation call was asked for at the same moment. */
class Replaced extends Error {}

/** Calls the person themselves, on the account of the first of their organizations that has a call left. */
async function callThem(userId: string, call: Pick<CallRequest, "number" | "kind" | "twiml" | "before">): Promise<CallNumberResult> {
  let refused: CallRefusal = "plan";
  try {
    for (const organizationId of await organizationsWithCalls(userId)) {
      const placed = await placeCall({ organizationId, userId, ...call });
      if ("callId" in placed) return { ok: true };
      refused = placed.refused;
      if (refused !== "limit" && refused !== "plan") break;
    }
  } catch (error) {
    if (error instanceof Replaced) return fail(...REFUSED.busy);
    if (!(error instanceof CallNotStarted)) throw error;
    console.warn("A phone call someone asked for did not start:", error.message);
    return fail(502, "We could not call this number. Check it and try again.");
  }
  return fail(...REFUSED[refused]);
}

/** Which key confirms which number for whom: a call to one number can never confirm another. */
const keyHash = (userId: string, numberHash: string, key: string) => keyedHash("code", `${userId}:${numberHash}:${key}`);

/**
 * Saves the number and calls it. The call asks for the key on the screen and never says it, so a stranger who picks up
 * a mistyped number cannot confirm it. Nobody is paged on the number before that.
 */
export async function startVerification(userId: string, raw: string): Promise<CallNumberResult> {
  const number = parsePhoneNumber(raw);
  if (!number) return fail(400, "Enter the number with its country code, for example +49 30 1234567. Some countries and special numbers cannot be called.");
  const [current] = await db.select({ verifiedAt: onCallPhoneNumbers.verifiedAt }).from(onCallPhoneNumbers).where(eq(onCallPhoneNumbers.userId, userId)).limit(1);
  if (current?.verifiedAt) return fail(409, "Remove your number first, then add the new one.");
  // Never 1, the key people press without thinking.
  const key = String(randomInt(2, 10));
  let call = "";
  const placed = await callThem(userId, {
    number, kind: "verify", twiml: confirmCall,
    before: async (id) => {
      call = id;
      const values = {
        number: encryptJson(number), lastDigits: number.slice(-2), verifiedAt: null, codeHash: keyHash(userId, keyedHash("number", number), key),
        codeExpiresAt: sql`now() + make_interval(mins => ${KEY_MINUTES})`, updatedAt: sql`now()`,
      };
      // Only the newest call can confirm: the screen shows its key. Of two asked for at once, the older one is not made.
      const newest = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`on-call:verify:${userId}`}, 0))`);
        const open = await tx.select({ id: onCallCalls.id }).from(onCallCalls).where(and(eq(onCallCalls.userId, userId), eq(onCallCalls.kind, "verify"), isNull(onCallCalls.endedAt))).orderBy(desc(onCallCalls.startedAt), desc(onCallCalls.id));
        if (open[0]?.id !== id) {
          await tx.update(onCallCalls).set({ endedAt: sql`now()`, refused: true }).where(eq(onCallCalls.id, id));
          return false;
        }
        await tx.update(onCallCalls).set({ endedAt: sql`now()` }).where(and(eq(onCallCalls.userId, userId), eq(onCallCalls.kind, "verify"), isNull(onCallCalls.endedAt), ne(onCallCalls.id, id)));
        const saved = await tx.insert(onCallPhoneNumbers).values({ userId, ...values }).onConflictDoUpdate({ target: onCallPhoneNumbers.userId, set: values, setWhere: isNull(onCallPhoneNumbers.verifiedAt) }).returning({ userId: onCallPhoneNumbers.userId });
        if (saved.length) return true;
        // Confirmed a moment ago with the call before: nothing is left to ask.
        await tx.update(onCallCalls).set({ endedAt: sql`now()`, refused: true }).where(eq(onCallCalls.id, id));
        return false;
      });
      if (!newest) throw new Replaced();
    },
  });
  return placed.ok ? { ok: true, call, key } : placed;
}

/** The key someone pressed in the call. One try for each call. */
export async function confirmByKey(call: { id: string; userId: string; numberHash: string }, key: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const tried = await tx.update(onCallCalls).set({ endedAt: sql`now()` }).where(and(eq(onCallCalls.id, call.id), isNull(onCallCalls.endedAt))).returning({ id: onCallCalls.id });
    if (!tried.length) return false;
    const saved = await tx.update(onCallPhoneNumbers).set({ verifiedAt: sql`now()`, codeHash: null, codeExpiresAt: null, updatedAt: sql`now()` })
      .where(and(eq(onCallPhoneNumbers.userId, call.userId), isNull(onCallPhoneNumbers.verifiedAt), eq(onCallPhoneNumbers.codeHash, keyHash(call.userId, call.numberHash, key)), sql`${onCallPhoneNumbers.codeExpiresAt} > now()`))
      .returning({ userId: onCallPhoneNumbers.userId });
    return saved.length > 0;
  });
}

export async function callToTest(userId: string): Promise<CallNumberResult> {
  const [row] = await db.select({ number: onCallPhoneNumbers.number }).from(onCallPhoneNumbers).where(and(eq(onCallPhoneNumbers.userId, userId), sql`${onCallPhoneNumbers.verifiedAt} IS NOT NULL`)).limit(1);
  if (!row) return fail(409, "Verify a phone number first.");
  return callThem(userId, { number: decryptJson<string>(row.number), kind: "test", twiml: testCall });
}

export async function removeCallNumber(userId: string): Promise<void> {
  await db.delete(onCallPhoneNumbers).where(eq(onCallPhoneNumbers.userId, userId));
}
