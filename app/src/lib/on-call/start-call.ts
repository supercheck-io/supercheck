/** Counts a call against its limits, then starts it. Every call goes through here, so none is dialled that is not counted. */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";

import { onCallCalls, type OnCallCallKind } from "@/db/schema";
import { emailAppUrl } from "@/emails/base-layout";
import { db } from "@/utils/db";

import { CallNotStarted, LONGEST_CALL_SECONDS, startCall } from "./phone-provider";
import { monthlyCallLimit } from "./plan";
import { tellCallsUsed } from "./plan-ending";

/** For confirmation and test calls, also the test of a policy, each kind on its own: per person, per organization, and per number over all accounts. */
const OWN_LIMITS = { personHour: 3, personDay: 6, organizationDay: 20, numberDay: 3 };
/** The longest call and some time to connect it and report its end. After this one that never reported its end no longer blocks the next. */
export const BUSY = sql`make_interval(secs => ${LONGEST_CALL_SECONDS + 30})`;
/** Counted, but the provider has not said yet whether it takes the call. One that stays unknown counts as made. */
const RESERVED = sql`(c.ended_at IS NULL AND c.started_at > now() - ${BUSY} AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.id = c.delivery_id AND (d.call_id IS NOT NULL OR d.call_result IS NOT NULL)))`;

/** Not reversible by trying all numbers or codes: that needs the server's secret. */
export function keyedHash(purpose: "number" | "code", value: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret && process.env.NODE_ENV !== "test") throw new Error("BETTER_AUTH_SECRET is required for phone calls");
  return createHmac("sha256", secret ?? "test-only").update(`supercheck:on-call-${purpose}:v1:${value}`).digest("hex");
}

/** The address the provider calls back, and signs. The token is random for each call and only its hash is stored. */
export const callbackUrl = (token: string) => `${emailAppUrl()}/api/on-call/calls/${token}`;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export type CallRequest = {
  organizationId: string; userId: string; number: string; kind: OnCallCallKind;
  deliveryId?: string; incidents?: Array<{ incidentId: string; runId: string }>;
  /** Looked at once more in the moment before the call. */
  stillNeeded?: SQL;
  twiml: (callbackUrl: string) => string;
  /** After the call was counted and before it starts. Gets its id here, not the provider's. */
  before?: (id: string) => Promise<void>;
};
/** `limit`: the calls of the month are used up. `plan`: it has none. `often`: too many calls to one's own number. `busy`: try again soon. The organization is locked, another call to this person is still going on, or one that may not be made after all has the last of the month. */
export type CallRefusal = "limit" | "plan" | "often" | "busy" | "not_needed";

/** The calls of this month, pages apart from confirmations and tests, so those never use up the calls that wake someone. */
const monthOf = (organizationId: string, page: boolean, only = sql`true`) => sql<number>`(SELECT count(*)::int FROM on_call_calls c
  WHERE c.organization_id = ${organizationId}::uuid AND NOT c.refused AND (c.kind = 'page') = ${page} AND c.started_at >= date_trunc('month', now(), 'UTC') AND ${only})`;

/** Tells the owners and admins once no call is left. To be called after the id of a call was saved, so of several at once the last one sees all. Never throws. */
export async function tellIfCallsUsed(organizationId: string): Promise<void> {
  try {
    const max = await monthlyCallLimit(organizationId);
    if (max === null) return;
    const [made] = await db.execute<{ all: boolean }>(sql`SELECT ${monthOf(organizationId, true, sql`NOT ${RESERVED}`)} >= ${max} AS all`);
    if (made!.all) await tellCallsUsed(organizationId);
  } catch (error) {
    console.error("On-call check of used phone calls failed:", error instanceof Error ? error.name : "unknown error");
  }
}

/** The id of the started call, or why there was none. Throws `CallNotStarted` when the provider did not take it. */
export async function placeCall(request: CallRequest): Promise<{ callId: string; startedAt: Date } | { refused: CallRefusal }> {
  const { organizationId, userId, kind, deliveryId = null } = request;
  const token = randomBytes(32).toString("base64url");
  const page = kind === "page";
  const numberHash = page ? null : keyedHash("number", request.number);
  const counted = await db.transaction(async (tx): Promise<{ id: string; startedAt: Date } | { refused: CallRefusal }> => {
    // One lock for all calls: two at once can pass no limit, and it is held for a few short reads only.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('on-call:calls', 0))`);
    // Counting the call needs the organization. While that is locked, for example by an account deletion, waiting for it would hold up the calls of everyone.
    if (!(await tx.execute(sql`SELECT 1 FROM organization WHERE id = ${organizationId}::uuid FOR KEY SHARE SKIP LOCKED`)).length) return { refused: "busy" };
    if (request.stillNeeded && !(await tx.execute(sql`SELECT 1 WHERE ${request.stillNeeded}`)).length) return { refused: "not_needed" };
    const max = await monthlyCallLimit(organizationId, tx);
    if (max === 0) return { refused: "plan" };
    const [used] = await tx.execute<{ month: number; made: number; busy: boolean; often: boolean }>(sql`SELECT
      ${monthOf(organizationId, page)} AS month, ${monthOf(organizationId, page, sql`NOT ${RESERVED}`)} AS made,
      EXISTS (SELECT 1 FROM on_call_calls c WHERE c.user_id = ${userId}::uuid AND NOT c.refused AND c.ended_at IS NULL AND c.started_at > now() - ${BUSY}) AS busy,
      ${page ? sql`false` : sql`(SELECT count(*) FILTER (WHERE c.user_id = ${userId}::uuid AND c.started_at > now() - interval '1 hour') >= ${OWN_LIMITS.personHour}
          OR count(*) FILTER (WHERE c.user_id = ${userId}::uuid) >= ${OWN_LIMITS.personDay} OR count(*) FILTER (WHERE c.organization_id = ${organizationId}::uuid) >= ${OWN_LIMITS.organizationDay}
          OR count(*) FILTER (WHERE c.number_hash = ${numberHash}) >= ${OWN_LIMITS.numberDay}
        FROM on_call_calls c WHERE c.kind = ${kind} AND c.number_hash IS NOT NULL AND c.started_at > now() - interval '1 day')`} AS often`);
    if (used!.often) return { refused: "often" };
    if (max !== null && used!.month >= max) return { refused: deliveryId && used!.made < max ? "busy" : "limit" };
    // Someone who asked for a call on their own number can ask again at once.
    if (deliveryId && used!.busy) return { refused: "busy" };
    const [call] = await tx.insert(onCallCalls).values({ organizationId, userId, deliveryId, kind, numberHash, tokenHash: hashToken(token), incidents: request.incidents ?? [] }).returning({ id: onCallCalls.id, startedAt: onCallCalls.startedAt });
    return call!;
  });
  if ("refused" in counted) {
    if (page && counted.refused === "limit") void tellCallsUsed(organizationId);
    return counted;
  }
  await request.before?.(counted.id);
  const url = callbackUrl(token);
  try {
    return { callId: await startCall({ to: request.number, twiml: request.twiml(url), callbackUrl: url }), startedAt: counted.startedAt };
  } catch (error) {
    if (error instanceof CallNotStarted && !error.mayRing) await db.update(onCallCalls).set({ refused: true }).where(eq(onCallCalls.id, counted.id));
    throw error;
  }
}
