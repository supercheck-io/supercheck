/**
 * An acknowledged incident that stays open asks "Still working on this?". No answer: the acknowledgement is taken back, so
 * everything that looks for incidents nobody has sees it again, and the same run pages from its first step. What was asked
 * is saved with the messages, so a crash can repeat a question but never lose the restart. The run is locked first, then
 * the incident, and only then is read what happened: an answer that was saved before counts, a later one waits for this.
 */
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import { onCallDeliveries, onCallRuns, sreIncidents, sreIncidentTimelineEvents } from "@/db/schema";
import { createLogger } from "@/lib/logger/index";
import { incidentHasFailingCheck } from "@/lib/sre/incident-lifecycle";
import { db } from "@/utils/db";

import { unstableText } from "./flapping";
import { pagingHeld } from "./held";
import { messagesTo, pageablePerson } from "./people";
import { answerBy, answered, lastActive, openedAt, pagingOn } from "./still-needed";

const logger = createLogger({ module: "on-call" }) as { error: (data: unknown, msg?: string) => void };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Run = typeof onCallRuns.$inferSelect;

/** A line in the activity of the incident. */
export const note = (tx: Tx, incidentId: string, data: Record<string, unknown>, actorUserId?: string) =>
  tx.insert(sreIncidentTimelineEvents).values({
    incidentId, eventType: "notification", actorType: actorUserId ? "user" : "system", actorUserId, eventData: { kind: "on_call", ...data },
  });

/** Incidents someone acknowledged this close together are asked about in one message. */
const TOGETHER = sql`interval '2 minutes'`;
const MAX_TOGETHER = 100;

/** Looks at the next run whose time may be up: asks, waits, or starts paging again. False when none is due. */
export async function askNext(skip: string[]): Promise<boolean> {
  return db.transaction(async (tx) => {
    // The organization before the incident, as account deletion locks them. One that is locked is left for the next look.
    const [next] = await tx.execute<{ id: string }>(sql`
      SELECT r.id FROM on_call_runs r JOIN organization o ON o.id = r.organization_id
      WHERE r.ask_at <= now() AND r.id <> ALL(${`{${skip.join(",")}}`}::uuid[])
      ORDER BY r.ask_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED FOR KEY SHARE OF o SKIP LOCKED`);
    if (!next) return false;
    const run = (await tx.select().from(onCallRuns).where(eq(onCallRuns.id, next.id)))[0]!;
    skip.push(run.id);
    const asked = await look(tx, run);
    if (!asked) return true;
    const others = await tx.select().from(onCallRuns).where(and(
      eq(onCallRuns.organizationId, run.organizationId), eq(onCallRuns.projectId, run.projectId), isNull(onCallRuns.askedAt), sql`${onCallRuns.askAt} <= now() + ${TOGETHER}`, sql`${onCallRuns.id} <> ALL(${`{${skip.join(",")}}`}::uuid[])`,
      sql`EXISTS (SELECT 1 FROM sre_incidents i WHERE i.id = ${onCallRuns.incidentId} AND i.acknowledged_by_user_id = ${asked}::uuid)`,
    )).orderBy(asc(onCallRuns.askAt)).limit(MAX_TOGETHER).for("update", { skipLocked: true });
    for (const other of others) {
      // On its own savepoint: trouble with one must not hold back the rest.
      await tx.transaction((inner) => look(inner, other, true)).then(() => skip.push(other.id), (error) => logger.error({ err: error, runId: other.id }, "Could not ask about an incident together with others"));
    }
    return true;
  });
}

type State = { over: boolean; off: boolean; acknowledged: boolean; answered: boolean; due: boolean; nextAsk: string; recovered: boolean; late: boolean };

/** The person who was asked just now, else undefined. `together`: another question goes out now, so this one may come a little early. */
async function look(tx: Tx, run: Run, together = false): Promise<string | undefined> {
  const [incident] = await tx.select({ acknowledgedBy: sreIncidents.acknowledgedByUserId, assignee: sreIncidents.assigneeUserId }).from(sreIncidents)
    .where(eq(sreIncidents.id, run.incidentId)).for("update", together ? { skipLocked: true } : undefined);
  if (!incident) return;
  const every = sql`make_interval(mins => r.ask_again_minutes)`;
  const [state] = await tx.execute<State>(sql`
    SELECT (i.status = 'resolved' OR ${openedAt} <> r.opened_at OR r.ask_again_minutes IS NULL
        -- Someone lowered the severity: that ends paging until it opens again.
        OR i.renotify_stopped_at IS NOT NULL) AS over,
      NOT ${pagingOn()} AS off,
      i.acknowledged_at IS NOT NULL AS acknowledged, coalesce(${answered}, false) AS answered,
      coalesce(${lastActive} + ${every} <= now() + ${together ? TOGETHER : sql`interval '0'`}, false) AS due, (coalesce(${lastActive}, now()) + ${every})::text AS "nextAsk",
      coalesce((SELECT t.event_data->>'state' FROM sre_incident_timeline_events t WHERE t.incident_id = i.id AND t.created_at >= r.opened_at
        AND t.event_data->>'state' IN ('recovered', 'failure_returned') ORDER BY t.created_at DESC LIMIT 1) = 'recovered', false) AS recovered,
      coalesce(${answerBy} <= now(), false) AS late
    FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
    WHERE r.id = ${run.id}::uuid`);
  // Without `asked`, a question that is still open is over, and the phone is told.
  const lookAgain = async (askAt: SQL | null, asked: SQL | null = null): Promise<undefined> => { await tx.update(onCallRuns).set({ askAt, askedAt: asked }).where(eq(onCallRuns.id, run.id)); };
  if (!state || state.over) return lookAgain(null);
  if (state.off) return lookAgain(sql`now() + interval '10 minutes'`);
  if (!state.acknowledged || (run.askedAt ? state.answered : !state.due)) return lookAgain(sql`${state.nextAsk}::timestamptz`);
  if ((state.recovered && !(await stillFails(tx, run.incidentId))) || (await pagingHeld(run.incidentId, new Date(), tx))) return lookAgain(sql`now() + interval '1 minute'`);

  const person = incident.acknowledgedBy && (await pageablePerson(run.organizationId, run.projectId, incident.acknowledgedBy, tx));
  if (person && !run.askedAt) {
    await tx.insert(onCallDeliveries).values(await messagesTo([person.id], { organizationId: run.organizationId, projectId: run.projectId, runId: run.id, kind: "test" }, tx));
    await note(tx, run.incidentId, { state: "asked", assigneeUserId: person.id });
    await lookAgain(sql`now()`, sql`now()`);
    return person.id;
  }
  // Every pass looks for an answer, so the phone soon says so.
  if (person && !state.late) return lookAgain(sql`now()`, sql`${onCallRuns.askedAt}`);
  await pageAgain(tx, run, incident, person ? "no_answer" : "cannot_be_paged");
}

async function stillFails(tx: Tx, incidentId: string) {
  const [row] = await tx.select({ failing: sql<boolean>`${incidentHasFailingCheck()}` }).from(sreIncidents).where(eq(sreIncidents.id, incidentId));
  return Boolean(row?.failing);
}

/** Where a run that starts again begins. A gap, so no earlier page counts as one of the step that runs. A multiple of the steps, so it is the first. */
export const startAgain = sql`(jsonb_array_length(${onCallRuns.steps}) * (${onCallRuns.position} / jsonb_array_length(${onCallRuns.steps}) + 2))`;

type AgainReason = "no_answer" | "cannot_be_paged";
/** Why a page of run `runId` that was written at `time` is one of a round that started again. Null when it is not. */
export const againReason = (runId: SQL, time: SQL) => sql<AgainReason | null>`(SELECT t.event_data->>'reason' FROM sre_incident_timeline_events t JOIN on_call_runs ar ON ar.incident_id = t.incident_id
  WHERE ar.id = ${runId} AND ar.restarted_at IS NOT NULL AND t.event_data->>'state' = 'paging_again' AND t.created_at >= ar.opened_at AND t.created_at <= ${time} ORDER BY t.created_at DESC LIMIT 1)`;

async function pageAgain(tx: Tx, run: Run, incident: { acknowledgedBy: string | null; assignee: string | null }, reason: AgainReason) {
  // Whoever acknowledged became the assignee: left there, the incident would still look taken, also by the next person.
  await tx.update(sreIncidents).set({ acknowledgedAt: null, acknowledgedByUserId: null, updatedAt: new Date(), ...(incident.assignee === incident.acknowledgedBy ? { assigneeUserId: null } : {}) }).where(eq(sreIncidents.id, run.incidentId));
  // Nothing of the earlier round may go out now, or replace the new page on a phone. A question has a notification of its own, which is cleared.
  await tx.update(onCallDeliveries).set({ status: sql`CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END`, ringAt: sql`CASE WHEN kind = 'test' THEN ring_at END` }).where(and(eq(onCallDeliveries.runId, run.id), sql`(${onCallDeliveries.status} = 'pending' OR ${onCallDeliveries.ringAt} IS NOT NULL)`));
  await tx.update(onCallRuns).set({
    status: "paging", position: startAgain, firstPosition: startAgain, nextStepAt: sql`now()`, acknowledgedByUserId: null, endedAt: null, restartedAt: sql`now()`,
    askedAt: null, askAt: sql`now() + make_interval(mins => ask_again_minutes)`,
  }).where(eq(onCallRuns.id, run.id));
  await note(tx, run.incidentId, { state: "paging_again", reason, ...(incident.acknowledgedBy ? { assigneeUserId: incident.acknowledgedBy } : {}) });
}

/** What a page says next to the incident: that someone had it, and that its check is unstable. Never holds up a page. */
export async function pageNotes(incidentIds: string[]): Promise<Map<string, string>> {
  const notes = await unstableText(incidentIds);
  try {
    const again = await db.select({ id: sreIncidents.id, reason: againReason(sql`${onCallRuns.id}`, sql`now()`) }).from(sreIncidents)
      .innerJoin(onCallRuns, and(eq(onCallRuns.incidentId, sreIncidents.id), sql`${onCallRuns.openedAt} = coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt})`))
      .where(and(inArray(sreIncidents.id, incidentIds), sql`${onCallRuns.restartedAt} IS NOT NULL`));
    for (const { id, reason } of again) notes.set(id, [`It was acknowledged, but ${reason === "cannot_be_paged" ? "that person can no longer be paged for this project" : "nobody answered whether they are still on it"}.`, notes.get(id)].filter(Boolean).join(" "));
  } catch (error) {
    logger.error({ err: error }, "Could not tell which pages started again");
  }
  return notes;
}
