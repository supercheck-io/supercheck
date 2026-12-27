/**
 * Phones people who do not answer a page, where the policy asks for it. A call comes on top of the app alert and the email
 * and never changes when those go out or when the next step starts. It is queued two minutes after a page that sounded:
 * one that went out quietly with another does not call. A call covers every page of its group that sounded before it; one that
 * sounds later, for a worse incident or in a later step, calls again.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";

import { onCallDeliveries as deliveries, onCallPhoneNumbers, onCallRuns, projects, sreIncidents, sreIncidentTimelineEvents } from "@/db/schema";
import { safeErrorFields } from "@/lib/log-safe-error";
import { createLogger } from "@/lib/logger/index";
import { decryptJson } from "@/lib/security/secret-crypto";
import { reportProblem } from "@/lib/sentry-lazy";
import { db } from "@/utils/db";

import { pageCall, testCall } from "./call-text";
import type { Delivery } from "./engine";
import { pagingHeld } from "./held";
import { LEASE_SECONDS, otherIncidents, ownClaim } from "./page-group";
import { pageablePerson } from "./people";
import { callsConfigured } from "./phone-provider";
import { placeCall } from "./start-call";
import { MAX_AGE_DAYS, runStillNeeded } from "./still-needed";

const logger = createLogger({ module: "on-call" }) as { error: (data: unknown, msg?: string) => void };

const WAIT = sql`interval '2 minutes'`;
/** A page older than this wakes nobody by phone, for example when a number is verified in the middle of an old incident. */
const NEWS = sql`interval '1 hour'`;
const MAX_ATTEMPTS = 5;
const retrySeconds = (attempts: number) => Math.min(15 * 2 ** (attempts - 1), 300);
/** Calls one app starts at the same time. */
const MAX_DIALLING = 5;
const MAX_PER_TICK = 200;

/**
 * Whether person `userId` still has to be called for run `runId`, as far as the database knows. Someone who passed the
 * page on is done, until it is passed back or a later step pages them. `since`: when they were paged.
 */
const callNeeded = (runId: SQL, userId: SQL, since: SQL) => sql`(${runStillNeeded(runId)}
  AND EXISTS (SELECT 1 FROM on_call_phone_numbers n WHERE n.user_id = ${userId} AND n.verified_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM on_call_runs cr JOIN sre_incidents ci ON ci.id = cr.incident_id WHERE cr.id = ${runId} AND cr.call_unanswered AND ci.severity IN ('sev1', 'sev2')
    AND NOT coalesce((SELECT t.actor_user_id = ${userId} AND t.event_data->>'assigneeUserId' <> ${userId}::text FROM sre_incident_timeline_events t
      WHERE t.incident_id = ci.id AND t.event_data->>'state' = 'passed' AND t.created_at > ${since} AND (t.actor_user_id = ${userId} OR t.event_data->>'assigneeUserId' = ${userId}::text)
      ORDER BY t.created_at DESC LIMIT 1), false)))`;

/** Writes the calls that are due now, one for each person and group of incidents. */
async function queueCalls() {
  await db.transaction(async (tx) => {
    // Another app that queues at this moment comes first, and this one then sees its calls.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('on-call:queue-calls', 0))`);
    await tx.execute(sql`
      INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, schedule_id, user_id, method, joined_id)
      SELECT uuidv7(), q.organization_id, q.project_id, 'page', q.run_id, q.position, q.schedule_id, q.user_id, 'call', q.first FROM (
        SELECT DISTINCT ON (d.user_id, coalesce(o.run_id, d.run_id)) d.organization_id, d.project_id, d.run_id, d.position, d.schedule_id, d.user_id, coalesce(o.id, d.id) AS first
        FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id
          LEFT JOIN on_call_deliveries t ON t.id = d.joined_id LEFT JOIN on_call_deliveries o ON o.id = coalesce(t.joined_id, d.joined_id)
        WHERE d.created_at > now() - make_interval(days => ${MAX_AGE_DAYS}) AND r.call_unanswered AND d.kind = 'page' AND d.user_id IS NOT NULL AND d.position IS NOT NULL
          AND d.status = 'sent' AND d.sent_at BETWEEN now() - ${NEWS} AND now() - ${WAIT} AND (d.joined_id IS NULL OR d.severity < t.severity)
          -- The phone says whether a page sounded. The email does for people without the app.
          AND (d.method = 'push' OR (d.method = 'email' AND NOT EXISTS (SELECT 1 FROM on_call_deliveries p WHERE p.run_id = d.run_id AND p.position = d.position AND p.user_id = d.user_id AND p.method = 'push' AND p.status = 'sent')))
          AND ${callNeeded(sql`d.run_id`, sql`d.user_id`, sql`d.created_at`)}
          -- Called since for this group, or told in the log why not.
          AND NOT EXISTS (SELECT 1 FROM on_call_deliveries c JOIN on_call_deliveries g ON g.id = c.joined_id
            WHERE c.method = 'call' AND c.user_id = d.user_id AND (c.status = 'pending' OR coalesce(c.sent_at, c.created_at) >= d.sent_at) AND g.run_id = coalesce(o.run_id, d.run_id) AND (c.status <> 'cancelled' OR c.call_result IS NOT NULL))
        ORDER BY d.user_id, coalesce(o.run_id, d.run_id), i.severity, d.sent_at, d.id) q
      LIMIT ${MAX_PER_TICK}`);
  });
}

/** Claimed like every other message: an app that dies here leaves the call to be made once more. */
async function claimCall(): Promise<Delivery | undefined> {
  const due = db.$with("due").as(db.select({ id: deliveries.id }).from(deliveries)
    .where(and(eq(deliveries.method, "call"), eq(deliveries.status, "pending"), sql`${deliveries.retryAt} <= now()`)).orderBy(deliveries.retryAt).limit(1).for("update", { skipLocked: true }));
  const [call] = await db.with(due).update(deliveries)
    .set({ attempts: sql`${deliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
    .where(sql`${deliveries.id} IN (SELECT id FROM ${due})`).returning();
  return call;
}

type Outcome = { status: "sent" | "failed" | "cancelled"; result?: "limit" | "plan" } | { waitSeconds: number };

/** The incident of this call and the others the person was paged for together with it: the same ones "Acknowledge all" in the app takes. Most severe first. */
async function incidentsOf(call: Delivery) {
  const others = await otherIncidents({ organizationId: call.organizationId, projectId: call.projectId, userId: call.userId }, call.runId!);
  return db.select({ incidentId: sreIncidents.id, runId: onCallRuns.id, title: sreIncidents.title, severity: sreIncidents.severity, projectName: projects.name })
    .from(onCallRuns).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId)).innerJoin(projects, eq(projects.id, onCallRuns.projectId))
    .where(and(eq(onCallRuns.organizationId, call.organizationId), inArray(onCallRuns.id, [call.runId!, ...others.map((other) => other.runId)])))
    .orderBy(sreIncidents.severity, sreIncidents.incidentNumber);
}

async function dial(call: Delivery): Promise<Outcome> {
  // The app that dialled died before it could note that, and the provider has reported the call since.
  if (call.callResult) return { status: "sent" };
  const person = call.userId && (await pageablePerson(call.organizationId, call.projectId, call.userId));
  if (!person) return { status: "failed" };
  if (call.runId) {
    const [run] = await db.select({ incidentId: onCallRuns.incidentId }).from(onCallRuns).where(eq(onCallRuns.id, call.runId)).limit(1);
    if (run && (await pagingHeld(run.incidentId, new Date()))) return { waitSeconds: 60 };
  }
  const [phone] = await db.select({ number: onCallPhoneNumbers.number }).from(onCallPhoneNumbers).where(and(eq(onCallPhoneNumbers.userId, person.id), sql`${onCallPhoneNumbers.verifiedAt} IS NOT NULL`)).limit(1);
  if (!phone) return { status: "cancelled" };
  const incidents = call.runId ? await incidentsOf(call) : [];
  const placed = await placeCall({
    organizationId: call.organizationId, userId: person.id, number: decryptJson<string>(phone.number), kind: call.runId ? "page" : "test", deliveryId: call.id,
    incidents: incidents.map(({ incidentId, runId }) => ({ incidentId, runId })),
    // They were paged at least two minutes before this call was written.
    stillNeeded: call.runId ? sql`(${callNeeded(sql`${call.runId}::uuid`, sql`${person.id}::uuid`, sql`(${call.createdAt.toISOString()}::timestamptz - ${WAIT})`)} AND EXISTS (SELECT 1 FROM on_call_deliveries WHERE ${ownClaim(call)}))` : undefined,
    twiml: (url) => (incidents.length ? pageCall(incidents, url) : testCall()),
  });
  if ("callId" in placed) {
    // The provider may already have reported on it.
    await db.update(deliveries).set({ callId: placed.callId }).where(eq(deliveries.id, call.id));
    return { status: "sent" };
  }
  if (placed.refused === "busy") return { waitSeconds: 15 };
  return { status: "cancelled", ...(placed.refused === "limit" || placed.refused === "plan" ? { result: placed.refused } : {}) };
}

async function makeCall(call: Delivery): Promise<void> {
  const mine = ownClaim(call);
  let outcome: Outcome | undefined;
  try {
    outcome = call.attempts > MAX_ATTEMPTS ? { status: "failed" } : await dial(call);
  } catch (error) {
    logger.error({ err: safeErrorFields(error), deliveryId: call.id }, "On-call phone call failed");
    if (call.attempts >= MAX_ATTEMPTS) {
      reportProblem("On-call phone call could not be made", ["on-call-call-failed"], { deliveryId: call.id });
      outcome = { status: "failed" };
    }
  }
  if (!outcome) return void (await db.update(deliveries).set({ retryAt: sql`now() + make_interval(secs => ${retrySeconds(call.attempts)})` }).where(mine));
  if ("waitSeconds" in outcome) return void (await db.update(deliveries).set({ attempts: call.attempts - 1, retryAt: sql`now() + make_interval(secs => ${outcome.waitSeconds})` }).where(mine));
  if (outcome.status !== "failed") {
    await db.update(deliveries).set({ status: outcome.status, ...(outcome.status === "sent" ? { sentAt: sql`now()` } : {}), ...(outcome.result ? { callResult: outcome.result } : {}) }).where(mine);
    return;
  }
  await db.transaction(async (tx) => {
    const [failed] = await tx.update(deliveries).set({ status: "failed", callResult: "failed" }).where(mine).returning({ id: deliveries.id });
    const [run] = failed && call.runId ? await tx.select({ incidentId: onCallRuns.incidentId }).from(onCallRuns).where(eq(onCallRuns.id, call.runId)).limit(1) : [];
    if (run) await tx.insert(sreIncidentTimelineEvents).values({ incidentId: run.incidentId, eventType: "notification", actorType: "system", eventData: { kind: "on_call", state: "call_failed", ...(call.userId ? { assigneeUserId: call.userId } : {}) } });
  });
}

/** Over all ticks, like the engine's own senders. */
let dialling = 0;

/** Makes every call that is due. Apart from the other messages, so a provider that hangs holds up no app alert or email. */
export async function makeCalls(stopping: () => boolean): Promise<void> {
  if (!callsConfigured()) {
    await db.update(deliveries).set({ status: "cancelled" }).where(and(eq(deliveries.method, "call"), eq(deliveries.status, "pending"), sql`${deliveries.retryAt} <= now()`));
    return;
  }
  await queueCalls();
  const callers: Promise<void>[] = [];
  while (!stopping() && dialling < MAX_DIALLING) {
    dialling += 1;
    callers.push((async () => {
      try {
        for (let call: Delivery | undefined; !stopping() && (call = await claimCall()); ) await makeCall(call);
      } finally {
        dialling -= 1;
      }
    })());
  }
  await Promise.all(callers);
}
