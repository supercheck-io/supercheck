/** What the phone provider reports about a call, and the key someone pressed. Only for requests whose signature was checked. */
import { and, eq, isNull, sql } from "drizzle-orm";

import { onCallCalls, onCallDeliveries, sreIncidents, user, type OnCallCallResult } from "@/db/schema";
import { assertOrgWritable } from "@/lib/deletion/org-state";
import { safeErrorFields } from "@/lib/log-safe-error";
import { createLogger } from "@/lib/logger/index";
import { acknowledgeIncident } from "@/lib/sre/incident-lifecycle";
import { db } from "@/utils/db";

import { confirmByKey } from "./call-number";
import { askAgain, nothing, sayAndEnd, spoken } from "./call-text";
import { pageablePerson } from "./people";
import { callbackUrl, hashToken } from "./start-call";
import { passedOnNow } from "./still-needed";

const logger = createLogger({ module: "on-call" }) as { error: (data: unknown, msg?: string) => void };

/** No call lasts this long. A key that arrives later, or after the call ended, is an old request sent again. */
const KEY_VALID = sql`interval '10 minutes'`;

/** The final states. A mailbox that picks up counts as answered: nobody pressed 1. */
const ENDED: Record<string, OnCallCallResult> = { completed: "answered", busy: "not_answered", "no-answer": "not_answered", failed: "failed", canceled: "failed" };

/** Only ever better than what is known already, so reports that are repeated or arrive in another order change nothing. */
const saveResult = ({ deliveryId, startedAt }: { deliveryId: string; startedAt: Date }, result: OnCallCallResult, callId: string | null) => db.update(onCallDeliveries)
  .set({
    callResult: result, status: sql`CASE WHEN ${onCallDeliveries.status} = 'pending' THEN 'sent' ELSE ${onCallDeliveries.status} END`, 
    // When it started, not when this arrives: a page sent in between was not part of it.
    sentAt: sql`coalesce(${onCallDeliveries.sentAt}, ${startedAt.toISOString()}::timestamptz)`,
    callId: sql`coalesce(${onCallDeliveries.callId}, ${callId && /^CA[0-9a-fA-F]{32}$/.test(callId) ? callId : null})`,
  })
  .where(and(eq(onCallDeliveries.id, deliveryId), eq(onCallDeliveries.method, "call"),
    sql`array_position(ARRAY['failed', 'not_answered', 'answered', 'acknowledged'], ${result}::text) > coalesce(array_position(ARRAY['failed', 'not_answered', 'answered', 'acknowledged'], ${onCallDeliveries.callResult}::text), 0)`));

type Call = Pick<typeof onCallCalls.$inferSelect, "id" | "startedAt" | "deliveryId" | "userId" | "organizationId" | "incidents" | "kind" | "numberHash"> & { projectId: string | null; fresh: boolean };

/** Returns what the provider does next, as TwiML. */
export async function handleCallback(token: string, params: URLSearchParams): Promise<string> {
  const [call] = await db.select({
    id: onCallCalls.id, startedAt: onCallCalls.startedAt, deliveryId: onCallCalls.deliveryId, userId: onCallCalls.userId, organizationId: onCallCalls.organizationId, incidents: onCallCalls.incidents, kind: onCallCalls.kind, numberHash: onCallCalls.numberHash,
    projectId: onCallDeliveries.projectId, fresh: sql<boolean>`(${onCallCalls.endedAt} IS NULL AND ${onCallCalls.startedAt} > now() - ${KEY_VALID})`,
  }).from(onCallCalls).leftJoin(onCallDeliveries, eq(onCallDeliveries.id, onCallCalls.deliveryId)).where(eq(onCallCalls.tokenHash, hashToken(token))).limit(1);
  if (!call) return nothing();
  const key = params.get("Digits");
  if (key !== null) return pressed(call, key, token, params.get("CallSid"));
  const result = ENDED[params.get("CallStatus") ?? ""];
  if (!result) return nothing();
  await db.update(onCallCalls).set({ endedAt: sql`now()` }).where(and(eq(onCallCalls.id, call.id), isNull(onCallCalls.endedAt)));
  if (call.deliveryId) await saveResult({ deliveryId: call.deliveryId, startedAt: call.startedAt }, result, params.get("CallSid"));
  return nothing();
}

async function pressed(call: Call, key: string, token: string, callId: string | null): Promise<string> {
  const { id, userId, projectId, organizationId, numberHash } = call;
  if (call.kind === "verify") {
    if (!call.fresh || !userId || !numberHash) return nothing();
    return sayAndEnd(await confirmByKey({ id, userId, numberHash }, key) ? "Thank you. This number is confirmed." : "That did not match. Ask for a new call on your screen.");
  }
  if (!call.fresh || !call.incidents.length || !userId || !projectId || !call.deliveryId) return nothing();
  if (key !== "1") return askAgain(callbackUrl(token), call.incidents.length);
  // They may have lost access since the call began.
  if (!(await pageablePerson(organizationId, projectId, userId))) return sayAndEnd("You can no longer acknowledge this.");
  let mine = 0;
  let resolved = 0;
  let failed = 0;
  let passed = 0;
  const taken: string[] = [];
  for (const { incidentId, runId } of call.incidents) {
    try {
      await assertOrgWritable(organizationId);
      const [now] = await db.execute<{ passed: boolean }>(sql`SELECT ${passedOnNow(sql`${runId}::uuid`, sql`${userId}::uuid`)} AS passed`);
      if (now!.passed) {
        passed += 1;
        continue;
      }
      const done = await acknowledgeIncident({ organizationId, projectId, userId }, incidentId, runId);
      if (!done.ok) {
        const [incident] = await db.select({ status: sreIncidents.status }).from(sreIncidents).where(and(eq(sreIncidents.id, incidentId), eq(sreIncidents.projectId, projectId))).limit(1);
        if (incident?.status === "resolved") resolved += 1;
        else failed += 1;
      } else if (done.changed) mine += 1;
      else {
        const [holder] = await db.select({ id: sreIncidents.acknowledgedByUserId, name: user.name }).from(sreIncidents).leftJoin(user, eq(user.id, sreIncidents.acknowledgedByUserId))
          .where(and(eq(sreIncidents.id, incidentId), eq(sreIncidents.projectId, projectId))).limit(1);
        if (holder?.id === userId) mine += 1;
        else taken.push(spoken(holder?.name ?? "", 60) || "Someone else");
      }
    } catch (error) {
      failed += 1;
      logger.error({ err: safeErrorFields(error), incidentId }, "Could not acknowledge from a phone call");
    }
  }
  if (mine) await saveResult({ deliveryId: call.deliveryId, startedAt: call.startedAt }, "acknowledged", callId);
  if (failed) return sayAndEnd(mine ? "Some of it could not be acknowledged. Please open the app." : "This could not be acknowledged. Please open the app.");
  if (mine) return sayAndEnd("Acknowledged. You have it.");
  if (taken.length) return sayAndEnd(`${taken[0]} has it already. You do not have to do anything.`);
  if (passed) return sayAndEnd("You passed it on. You do not have to do anything.");
  return sayAndEnd(resolved ? "It is resolved already. You do not have to do anything." : "There is nothing left to acknowledge.");
}
