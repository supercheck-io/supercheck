/**
 * Phones people who do not answer a page, where the policy asks for it. A call comes on top of the app alert and the email
 * and never changes when those go out or when the next step starts. It is queued two minutes after a page that sounded, or
 * was written when no message about it could be sent. One that went out quietly with another is in that one's call, and gets its own when that one no longer calls. A call covers every page of its group that sounded before it; one that
 * sounds later, for a worse incident or in a later step, calls again. One that is held, for maintenance for example, is left out
 * of the call and holds up nobody else's; it calls once the hold ends, if its page is still news.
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
import { placeCall, tellIfCallsUsed } from "./start-call";
import { MAX_AGE_DAYS, passedOn, runStillNeeded } from "./still-needed";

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
  AND EXISTS (SELECT 1 FROM on_call_runs cr JOIN sre_incidents ci ON ci.id = cr.incident_id WHERE cr.id = ${runId} AND cr.call_unanswered AND ci.severity IN ('sev1', 'sev2'))
  AND NOT ${passedOn(runId, userId, since)})`;

/** Since when page `p` waits for an answer. One that failed was never sent. */
const waitsSince = (p: SQL) => sql`coalesce(${p}.sent_at, ${p}.created_at)`;
/** Page `p` went out, or every message of its step to this person failed. While one may still arrive, nobody is called. */
const outOrFailed = (p: SQL) => sql`(${p}.status = 'sent' OR (${p}.status = 'failed' AND NOT EXISTS (SELECT 1 FROM on_call_deliveries m
  WHERE m.run_id = ${p}.run_id AND m.position = ${p}.position AND m.user_id = ${p}.user_id AND m.kind = 'page' AND m.method <> 'call' AND m.status IN ('pending', 'sent'))))`;

/** Whether a call since then was about run `runId`, whichever incident it was for. Failed pages can be in one group by email and in two by phone: then two calls would be about the same incidents. */
const calledAbout = (runId: SQL, userId: SQL, since: SQL, other = sql`true`) => sql`EXISTS (SELECT 1 FROM on_call_calls k
  WHERE k.user_id = ${userId} AND k.kind = 'page' AND k.started_at >= ${since} AND NOT k.refused AND k.incidents @> jsonb_build_array(jsonb_build_object('runId', ${runId})) AND ${other})`;

/** Page `j`, which sounded for a quiet one to person `userId`, still leads to a call that covers both. */
const soundedCalls = (userId: SQL, held: SQL) => sql`(${callNeeded(sql`j.run_id`, userId, sql`j.created_at`)}
  AND NOT ${calledAbout(sql`j.run_id`, userId, waitsSince(sql`j`))}
  AND EXISTS (SELECT 1 FROM on_call_runs fr WHERE fr.id = j.run_id AND j.position >= fr.first_position AND fr.incident_id <> ALL(${held})))`;

/** FROM and WHERE of every page that has waited long enough and was not answered. `quiet`: which of the pages that made no sound count. */
const unanswered = (quiet: SQL) => sql`FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id
    LEFT JOIN on_call_deliveries j ON j.id = d.joined_id LEFT JOIN on_call_deliveries o ON o.id = coalesce(j.joined_id, d.joined_id)
  WHERE d.created_at > now() - make_interval(days => ${MAX_AGE_DAYS}) AND r.call_unanswered AND d.kind = 'page' AND d.user_id IS NOT NULL AND d.position IS NOT NULL
    -- Paging began again: only the pages since then are waiting for an answer.
    AND d.position >= r.first_position
    AND ${outOrFailed(sql`d`)} AND ${waitsSince(sql`d`)} BETWEEN now() - ${NEWS} AND now() - ${WAIT} AND (d.status = 'failed' OR d.joined_id IS NULL OR d.severity < j.severity
      -- The page it was quiet for never calls, already did without this one, or was answered, passed on or held before it did: no call would come for either.
      OR ${quiet})
    -- The phone says whether a page sounded. The email does for people without the app.
    AND (d.method = 'push' OR (d.method = 'email' AND NOT EXISTS (SELECT 1 FROM on_call_deliveries p WHERE p.run_id = d.run_id AND p.position = d.position AND p.user_id = d.user_id AND p.method = 'push' AND p.status = d.status)))
    AND ${callNeeded(sql`d.run_id`, sql`d.user_id`, sql`d.created_at`)} AND NOT ${calledAbout(sql`d.run_id`, sql`d.user_id`, waitsSince(sql`d`))}
    -- Called since for this group, or told in the log why not. A call that left this incident out does not count.
    AND NOT EXISTS (SELECT 1 FROM on_call_deliveries c JOIN on_call_deliveries g ON g.id = c.joined_id
      WHERE c.method = 'call' AND c.user_id = d.user_id AND (c.status = 'pending' OR coalesce(c.sent_at, c.created_at) >= ${waitsSince(sql`d`)}) AND g.run_id = coalesce(o.run_id, d.run_id) AND (c.status <> 'cancelled' OR c.call_result IS NOT NULL)
        AND NOT (c.status = 'sent' AND EXISTS (SELECT 1 FROM on_call_calls k WHERE k.delivery_id = c.id AND NOT k.refused AND NOT k.incidents @> jsonb_build_array(jsonb_build_object('runId', d.run_id)))))`;

/** Writes the calls that are due now, one for each person and group of incidents. */
async function queueCalls() {
  // shortcut: one check per unanswered incident on every tick, make it part of the query if very many are held at once.
  const held: string[] = [];
  for (const { id } of await db.execute<{ id: string }>(sql`SELECT DISTINCT i.id ${unanswered(sql`true`)}`)) if (await pagingHeld(id, new Date())) held.push(id);
  const heldIds = sql`${`{${held.join(",")}}`}::uuid[]`;
  await db.transaction(async (tx) => {
    // Another app that queues at this moment comes first, and this one then sees its calls.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('on-call:queue-calls', 0))`);
    await tx.execute(sql`
      INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, schedule_id, user_id, method, joined_id)
      SELECT uuidv7(), q.organization_id, q.project_id, 'page', q.run_id, q.position, q.schedule_id, q.user_id, 'call', q.first FROM (
        SELECT DISTINCT ON (d.user_id, coalesce(o.run_id, d.run_id)) d.organization_id, d.project_id, d.run_id, d.position, d.schedule_id, d.user_id, coalesce(o.id, d.id) AS first
        ${unanswered(sql`NOT ${soundedCalls(sql`d.user_id`, heldIds)}`)} AND i.id <> ALL(${heldIds})
        ORDER BY d.user_id, coalesce(o.run_id, d.run_id), i.severity, ${waitsSince(sql`d`)}, d.id) q
      -- One of a locked organization waits for a later tick, as in the engine: waiting for it here would hold up every call.
      JOIN organization org ON org.id = q.organization_id LIMIT ${MAX_PER_TICK} FOR KEY SHARE OF org SKIP LOCKED`);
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

/** The incident of this call and the others the person was paged for together with it: the same ones "Acknowledge all" in the app takes, without those that are held. Most severe first. */
async function incidentsOf(call: Delivery) {
  const others = await otherIncidents({ organizationId: call.organizationId, projectId: call.projectId, userId: call.userId }, call.runId!);
  const all = await db.select({ incidentId: sreIncidents.id, runId: onCallRuns.id, title: sreIncidents.title, severity: sreIncidents.severity, projectName: projects.name })
    .from(onCallRuns).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId)).innerJoin(projects, eq(projects.id, onCallRuns.projectId))
    .where(and(eq(onCallRuns.organizationId, call.organizationId), inArray(onCallRuns.id, [call.runId!, ...others.map((other) => other.runId)])))
    .orderBy(sreIncidents.severity, sreIncidents.incidentNumber);
  const now = new Date();
  const incidents: typeof all = [];
  for (const incident of all) if (!(await pagingHeld(incident.incidentId, now))) incidents.push(incident);
  return incidents;
}

async function dial(call: Delivery): Promise<Outcome> {
  // The app that dialled died before it could note that, and the provider has reported the call since.
  if (call.callResult) return { status: "sent" };
  const person = call.userId && (await pageablePerson(call.organizationId, call.projectId, call.userId));
  if (!person) return { status: "failed" };
  const [phone] = await db.select({ number: onCallPhoneNumbers.number }).from(onCallPhoneNumbers).where(and(eq(onCallPhoneNumbers.userId, person.id), sql`${onCallPhoneNumbers.verifiedAt} IS NOT NULL`)).limit(1);
  if (!phone) return { status: "cancelled" };
  const incidents = call.runId ? await incidentsOf(call) : [];
  // Held since it was written: not waiting for the end lets the next look call for others of the group.
  if (call.runId && !incidents.some(({ runId }) => runId === call.runId)) return { status: "cancelled" };
  const placed = await placeCall({
    organizationId: call.organizationId, userId: person.id, number: decryptJson<string>(phone.number), kind: call.runId ? "page" : "test", deliveryId: call.id,
    incidents: incidents.map(({ incidentId, runId }) => ({ incidentId, runId })),
    // They were paged at least two minutes before this call was written.
    stillNeeded: call.runId ? sql`(${callNeeded(sql`${call.runId}::uuid`, sql`${person.id}::uuid`, sql`(${call.createdAt.toISOString()}::timestamptz - ${WAIT})`)} AND EXISTS (SELECT 1 FROM on_call_deliveries WHERE ${ownClaim(call)})
      AND EXISTS (SELECT 1 FROM on_call_deliveries p WHERE p.run_id = ${call.runId}::uuid AND p.position = ${call.position} AND p.user_id = ${person.id}::uuid AND p.kind = 'page' AND p.method <> 'call' AND ${outOrFailed(sql`p`)} AND ${waitsSince(sql`p`)} > now() - ${NEWS}
        AND NOT ${calledAbout(sql`p.run_id`, sql`p.user_id`, waitsSince(sql`p`), sql`k.delivery_id IS DISTINCT FROM ${call.id}::uuid`)}))` : undefined,
    twiml: (url) => (incidents.length ? pageCall(incidents, url) : testCall()),
  });
  if ("callId" in placed) {
    // In one write, whoever has the claim now: an app that stops here must not leave a call that is made again. The provider may already have reported on it.
    await db.update(deliveries).set({ callId: placed.callId, status: "sent", sentAt: placed.startedAt }).where(eq(deliveries.id, call.id));
    if (call.runId) void tellIfCallsUsed(call.organizationId);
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
    await db.update(deliveries).set({ status: outcome.status, ...(outcome.result ? { callResult: outcome.result } : {}) }).where(mine);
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
