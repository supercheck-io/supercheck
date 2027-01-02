/**
 * Pages people about unacknowledged incidents. Runs every 15 seconds in every app replica and needs only Postgres, so a
 * page survives a restart and a Redis outage. The incident row decides: any incident that qualifies and has no run gets
 * one, so no code that opens an incident has to remember to page. A step and its messages are saved together before
 * anything is sent; a message is marked sent after the send, so a crash can repeat one but never lose it.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";

import { onCallDeliveries, onCallOverrides, onCallRuns, onCallSchedules, sreIncidents, sreIncidentTimelineEvents, type EscalationStep } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { createLogger } from "@/lib/logger/index";
import { reportProblem } from "@/lib/sentry-lazy";
import { listProjectAdmins } from "@/lib/sre/incident-watchers";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

import { makeCalls } from "./calls";
import { isUpdate, lastRun, quietUntil, type LastRun } from "./flapping";
import { loadRotation, onlyPerson, pagedThisRound, roundsOver, scheduleTarget } from "./load-rotation";
import { afterSend, claimAdminMessages, claimGroupRing, claimHandledPages, claimPages, claimQuestions, joinedTo, LEASE_SECONDS, ownClaim, releaseEmails, ringAgainAt, type Batch } from "./page-group";
import { ringAgain, sendDelivery, sendHandled } from "./page-send";
import { canRespond, listResponders, messagesTo, pageablePerson } from "./people";
import { pagingHeld } from "./held";
import { onCallAt, shiftsBetween } from "./rotation";
import { hasOnCall } from "./plan";
import { projectsUsing } from "./schedule-use";
import { toldOften } from "./shift-changes";
import { incidentsToPage, isQuestion, MAX_AGE_DAYS, messageNeeded, openedAt, runFresh, runStillNeeded, stepHeld, stepStillRuns, stillNeeded } from "./still-needed";
import { askNext, note, startAgain } from "./still-working";

const logger = createLogger({ module: "on-call" }) as { error: (data: unknown, msg?: string) => void };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Run = typeof onCallRuns.$inferSelect;
export type Delivery = typeof onCallDeliveries.$inferSelect;
export type OnCallScope = { organizationId: string; projectId: string; userId: string };

const TICK_MS = 15_000;
const DAY_MS = 86_400_000;
const MAX_ATTEMPTS = 5;
/** Per person, schedule and hour, however often a shift changes hands: these can ring through silent mode. */
const MAX_SHIFT_NOTICES = 3;
/** Below LEASE_SECONDS, so one that waits is not taken for one being sent. */
const retrySeconds = (attempts: number) => Math.min(15 * 2 ** (attempts - 1), 120);
/** Messages one app sends at the same time. No more than the mail pool has connections: one waiting there would time out here and still go out later. */
const SENDERS = { mail: 5, phone: 10 };
type Lane = keyof typeof SENDERS;
/** From this moment: the transaction may have waited for a lock since its own now(). */
const waitFrom = (minutes: number) => sql`clock_timestamp() + make_interval(mins => ${minutes})`;
/** Runs one tick opens, steps it takes and schedules it looks at, so a flood of incidents does not hold back the messages already waiting. */
const MAX_PER_TICK = 200;

/** Opens a run for every incident that should page and has none in this open period, or starts the one it has again. One of an organization that is locked, for example by an account deletion, waits for the next tick, so it does not hold up the others. */
async function openRuns() {
  await db.execute(sql`
    INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, policy_id, steps, repeat_count, call_unanswered, ask_again_minutes, ask_at)
    SELECT uuidv7(), i.organization_id, i.project_id, i.id, ${openedAt}, ep.id, ep.steps, ep.repeat_count, ep.call_unanswered, ep.ask_again_minutes, now() + make_interval(mins => ep.ask_again_minutes)
    ${incidentsToPage()}
    ORDER BY ${openedAt} LIMIT ${MAX_PER_TICK} FOR KEY SHARE OF o SKIP LOCKED
    ON CONFLICT (incident_id, opened_at) DO UPDATE SET status = 'paging', position = ${startAgain}, first_position = ${startAgain}, next_step_at = now(), ended_at = NULL
      WHERE on_call_runs.status = 'stopped'`);
}

async function endRuns() {
  await db.execute(sql`
    UPDATE on_call_runs run SET
      status = CASE
        WHEN i.status = 'resolved' OR coalesce(i.reopened_at, i.created_at) <> r.opened_at THEN 'resolved'
        WHEN i.acknowledged_at IS NOT NULL THEN 'acknowledged' ELSE 'stopped' END,
      acknowledged_by_user_id = CASE WHEN coalesce(i.reopened_at, i.created_at) = r.opened_at THEN i.acknowledged_by_user_id END,
      ended_at = now()
    FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
    WHERE run.id = r.id AND run.status = 'paging' AND NOT ${stillNeeded}`);
}

/** Waits for an acknowledge in flight, and makes a later one wait for this transaction: one of them comes first. */
async function lockIfNeeded(tx: Tx, runId: string) {
  // Every message needs the organization, which account deletion locks before incidents and schedules.
  await tx.execute(sql`SELECT 1 FROM organization WHERE id = (SELECT organization_id FROM on_call_runs WHERE id = ${runId}::uuid) FOR KEY SHARE`);
  const [row] = await tx.execute<{ held: boolean; fresh: boolean }>(sql`
    SELECT ${stepHeld} AS held, ${runFresh} AS fresh FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
    WHERE r.id = ${runId}::uuid AND ${stillNeeded} FOR SHARE OF i`);
  return row;
}

type Target = { userId?: string | null; channelId?: string; scheduleId?: string; reachable: boolean };

/** Who a step pages at `now`. Shared with who-is-paged.ts, which must not name someone this passes over. */
export async function resolveTarget(tx: Pick<Tx, "select">, run: Pick<Run, "organizationId" | "projectId">, step: EscalationStep, now: Date, paged: string[] = []): Promise<Target> {
  // A disabled or deleted channel fails when it is sent, which moves the page on.
  if (step.targetType === "channel") return { channelId: step.targetId, reachable: true };
  const userId = step.targetId;
  if (step.targetType === "schedule") {
    // Whoever the schedule names can be paged: it passes over people who lost access.
    const { found, userId } = await scheduleTarget(run, step, now, paged, tx);
    return { userId, scheduleId: found ? step.targetId : undefined, reachable: Boolean(userId) };
  }
  const person = await pageablePerson(run.organizationId, run.projectId, userId, tx);
  return { userId, reachable: Boolean(person) };
}

const stepTarget = async (tx: Tx, run: Run, position: number, now: Date) => {
  const step = run.steps[position % run.steps.length]!;
  return resolveTarget(tx, run, step, now, step.next ? await pagedThisRound(run, position, tx) : []);
};

/** Existing ids only: a deleted person or channel must not make the whole step fail on its foreign key. */
async function existing(tx: Tx, table: "user" | "notification_providers", id: string | null | undefined) {
  if (!id) return null;
  const rows = await tx.execute(sql`SELECT id FROM ${sql.identifier(table)} WHERE id = ${id}::uuid FOR KEY SHARE`);
  return rows.length ? id : null;
}

async function alreadyPaged(tx: Tx, runId: string, position: number, userId: string) {
  const [row] = await tx.select({ id: onCallDeliveries.id }).from(onCallDeliveries)
    .where(and(eq(onCallDeliveries.runId, runId), eq(onCallDeliveries.position, position), eq(onCallDeliveries.userId, userId), sql`${onCallDeliveries.status} IN ('pending', 'sent')`)).limit(1);
  return Boolean(row);
}

/** Every schedule a step may try, in the order a change to someone's access locks them. */
async function lockSchedules(tx: Tx, run: Run) {
  const schedules = run.steps.filter((step) => step.targetType === "schedule").map((step) => step.targetId);
  if (schedules.length) await tx.select({ id: onCallSchedules.id }).from(onCallSchedules).where(inArray(onCallSchedules.id, schedules)).orderBy(asc(onCallSchedules.id)).for("share");
}

/** The first step that reaches someone now. */
async function firstStep(tx: Tx, run: Run, now: Date): Promise<{ index: number; target: Target } | undefined> {
  for (const index of run.steps.keys()) {
    const target = await stepTarget(tx, run, index, now);
    if (target.reachable) return { index, target };
  }
}

/** Whether the steps from `position` on reach nobody before paging ends. */
async function nobodyLeft(tx: Tx, run: Run, position: number, now: Date): Promise<boolean> {
  for (let tried = 0; tried < run.steps.length; position += 1, tried += 1) {
    if (await roundsOver(run, position, now, tx)) return true;
    const target = await stepTarget(tx, run, position, now);
    if (target.reachable && ((await existing(tx, "user", target.userId)) ?? (await existing(tx, "notification_providers", target.channelId)))) return false;
  }
  return true;
}

/** The check failed again soon after this person acknowledged it: they are told once, without an alarm. False when it has to ring. */
async function keepQuiet(tx: Tx, run: Run, last: LastRun, now: Date): Promise<boolean> {
  if (!last.acknowledgedBy) return false;
  const target = (await firstStep(tx, run, now))?.target;
  if (!target || target.userId !== last.acknowledgedBy || !(await quietUntil(run.id, last.acknowledgedBy, tx))) return false;
  const [told] = await tx.select({ id: onCallDeliveries.id }).from(onCallDeliveries).where(and(eq(onCallDeliveries.runId, run.id), isNull(onCallDeliveries.position))).limit(1);
  if (!told) {
    const [incident] = await tx.select({ severity: sreIncidents.severity }).from(sreIncidents).where(eq(sreIncidents.id, run.incidentId));
    await tx.insert(onCallDeliveries).values(await messagesTo([last.acknowledgedBy], { organizationId: run.organizationId, projectId: run.projectId, runId: run.id, kind: "page", scheduleId: target.scheduleId, severity: incident!.severity }, tx));
    await note(tx, run.incidentId, { state: "told_quietly", assigneeUserId: last.acknowledgedBy });
  }
  // Every pass looks again: a hand-over or a rise in severity rings at once.
  await tx.update(onCallRuns).set({ nextStepAt: sql`now() + interval '10 seconds'` }).where(eq(onCallRuns.id, run.id));
  return true;
}

/** Goes on where the last run was. The step that still waits pages its person again, since their phone said it was over, but its wait does not start again. True when there is nothing more to do now. */
async function goOn(tx: Tx, run: Run, last: LastRun, now: Date): Promise<boolean> {
  run.position = last.position;
  if (!last.waiting) return false;
  const position = last.position - 1;
  const target: Target = last.passedTo
    ? { userId: last.passedTo, reachable: Boolean(await pageablePerson(run.organizationId, run.projectId, last.passedTo, tx)) }
    : await stepTarget(tx, run, position, now);
  const channelId = await existing(tx, "notification_providers", target.channelId);
  // Nobody to wait for: the next step is due.
  if (!target.reachable || !(target.userId ?? channelId)) return false;
  const message = { organizationId: run.organizationId, projectId: run.projectId, runId: run.id, kind: "page" as const, position, scheduleId: target.scheduleId };
  await tx.insert(onCallDeliveries).values(target.userId ? await messagesTo([target.userId], message, tx) : [{ ...message, channelId, method: "chat" }]);
  await note(tx, run.incidentId, { state: "paged", again: true, ...(last.passedTo ? { passed: true } : {}), step: (position % run.steps.length) + 1, ...(target.userId ? { assigneeUserId: target.userId } : { channels: [{ providerId: channelId }] }) });
  await tx.update(onCallRuns).set({ position: last.position, nextStepAt: sql`${last.nextStepAt}::timestamptz` }).where(eq(onCallRuns.id, run.id));
  return true;
}

/** Nobody acknowledged. `position`: the end of the policy, or null when paging goes on or starts again, so it does not count as a page of a step. `paged`: who is paged again now, so needs no second message; with no other admin nobody is told. */
async function tellAdmins(tx: Tx, run: Run, position: number | null, paged?: string | null, state: "exhausted" | "admins_told" = "exhausted") {
  const message = { organizationId: run.organizationId, projectId: run.projectId, runId: run.id, kind: "fallback" as const, position };
  const admins = (await listProjectAdmins(run.organizationId, run.projectId, tx)).filter(({ id }) => id !== paged);
  if (paged && !admins.length) return;
  await tx.insert(onCallDeliveries).values(admins.length ? await messagesTo(admins.map(({ id }) => id), message, tx) : [{ ...message, method: "email", status: "nobody" }]);
  await note(tx, run.incidentId, { state, emailed: admins.length });
}

/** The longest the next step waits for this one's phone page to go out or be tried twice. Longer than a claim, so a page whose app died is sent by another. */
const FIRST_PAGE_WAIT = sql`interval '3 minutes'`;

/** Takes the next step of one due run: pages its target, or the first later one that reaches someone. False when none is due. */
async function takeStep(skip: string[]): Promise<boolean> {
  return db.transaction(async (tx) => {
    // A run of a locked organization stays due, as in openRuns.
    const [next] = await tx.execute<{ id: string }>(sql`
      SELECT r.id FROM on_call_runs r JOIN organization o ON o.id = r.organization_id
      WHERE r.status = 'paging' AND r.next_step_at <= now() AND r.id <> ALL(${`{${skip.join(",")}}`}::uuid[])
        -- A phone is not paged for a step that is over, so a page nobody could send yet would be lost.
        AND (r.next_step_at <= now() - ${FIRST_PAGE_WAIT} OR NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = r.id AND d.position = r.position - 1
          AND d.kind = 'page' AND d.method = 'push' AND d.status = 'pending' AND d.attempts <= 1))
      ORDER BY r.next_step_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED FOR KEY SHARE OF o SKIP LOCKED`);
    if (!next) return false;
    const due = (await tx.select().from(onCallRuns).where(eq(onCallRuns.id, next.id)))[0]!;
    skip.push(due.id);
    const state = await lockIfNeeded(tx, due.id);
    if (!state) return true;
    const now = new Date();
    const held = await pagingHeld(due.incidentId, now, tx);
    if (held) {
      if (!state.held) await note(tx, due.incidentId, { state: "paging_held", runId: due.id, position: due.position });
      await tx.update(onCallRuns).set({ nextStepAt: sql`now() + interval '1 minute'` }).where(eq(onCallRuns.id, due.id));
      return true;
    }

    await lockSchedules(tx, due);

    const ids = { organizationId: due.organizationId, projectId: due.projectId, runId: due.id };
    if (state.held && !state.fresh) {
      await tx.update(onCallRuns).set({ status: "stopped", endedAt: sql`now()` }).where(eq(onCallRuns.id, due.id));
      await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(and(eq(onCallDeliveries.runId, due.id), eq(onCallDeliveries.status, "pending")));
      // A cancelled page without a step explains the stop even when no message ever went out.
      await tx.insert(onCallDeliveries).values({ ...ids, kind: "page", method: "email", status: "cancelled" });
      await note(tx, due.incidentId, { state: "hold_expired" });
      return true;
    }
    if (due.position === 0) {
      const before = await lastRun(tx, due.id);
      if (before && (await keepQuiet(tx, due, before, now))) return true;
      if (before?.goOn && (await goOn(tx, due, before, now))) return true;
      // The last wait ended while the check passed, or its person can no longer be paged: the admins hear it now, and paging starts again.
      const over = before?.goOn && (await nobodyLeft(tx, due, before.position, now));
      if (over) due.position = 0;
      // It rings from here: an update that comes later would cut the alarm off.
      await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(and(eq(onCallDeliveries.runId, due.id), isNull(onCallDeliveries.position), eq(onCallDeliveries.status, "pending")));
      // When nobody can be rung again, they are told below.
      const first = over ? await firstStep(tx, due, now) : undefined;
      if (first) await tellAdmins(tx, due, null, first.target.userId);
    }
    const size = due.steps.length;
    let position = due.position;
    for (let tried = 0; tried < size; position += 1, tried += 1) {
      if (await roundsOver(due, position, now, tx)) break;
      // One person is on call and did not answer: they are paged again, and the admins hear it already now.
      const alone = position >= due.firstPosition + size ? await onlyPerson(due, now, tx) : null;
      if (alone && position === due.firstPosition + size) await tellAdmins(tx, due, null, (await firstStep(tx, due, now))?.target.userId, "admins_told");
      const step = due.steps[position % size]!;
      const target = await stepTarget(tx, due, position, now);
      const userId = await existing(tx, "user", target.userId);
      const channelId = await existing(tx, "notification_providers", target.channelId);
      const reachable = target.reachable && Boolean(userId ?? channelId);
      // Said once, in the first round, that there is no next person.
      if (alone && step.next && !reachable) continue;
      // Someone passed the held page to this same person already.
      if (!(reachable && userId && (await alreadyPaged(tx, due.id, position, userId)))) {
        const message = { ...ids, kind: "page" as const, position, scheduleId: target.scheduleId };
        await tx.insert(onCallDeliveries).values(
          reachable && userId ? await messagesTo([userId], message, tx)
            : [{ ...message, userId, channelId, method: step.targetType === "channel" ? "chat" : "email", status: reachable ? "pending" : "nobody" }],
        );
        await note(tx, due.incidentId, { state: reachable ? "paged" : "nobody", step: (position % size) + 1, ...(userId ? { assigneeUserId: userId } : {}), ...(channelId ? { channels: [{ providerId: channelId }] } : {}) });
      }
      if (!reachable) continue;
      await tx.update(onCallRuns).set({ position: position + 1, nextStepAt: waitFrom(step.waitMinutes) }).where(eq(onCallRuns.id, due.id));
      return true;
    }

    // Nobody acknowledged, or no step reaches anyone.
    const last = Math.max(position, due.firstPosition + size * (due.repeatCount + 1));
    await tellAdmins(tx, due, last);
    await tx.update(onCallRuns).set({ status: "exhausted", position: last, endedAt: sql`now()` }).where(eq(onCallRuns.id, due.id));
    return true;
  });
}

/** Tells people when their shift starts, and the next one up to a day before. */
async function announceShift(): Promise<boolean> {
  return db.transaction(async (tx) => {
    // An organization that is locked, for example by an account deletion, is left for the next look: waiting for it with the schedule held would block both.
    const [due] = await tx.execute<{ id: string; organization_id: string; announced_user_id: string | null }>(sql`
      SELECT s.id, s.organization_id, s.announced_user_id FROM on_call_schedules s JOIN organization o ON o.id = s.organization_id
      WHERE s.next_check_at <= now() AND ${notInPendingOrganization(sql`o.id`)}
      ORDER BY s.next_check_at LIMIT 1 FOR UPDATE OF s SKIP LOCKED FOR KEY SHARE OF o SKIP LOCKED`);
    if (!due) return false;
    const schedule = { id: due.id, organizationId: due.organization_id, announced: due.announced_user_id };
    const now = new Date();
    const included = await hasOnCall(schedule.organizationId, tx);
    const usedBy = included ? await projectsUsing(schedule.organizationId, [schedule.id], tx) : [];
    // Being on call means nothing until a policy pages the schedule, or while the plan has no on-call. Whoever it is then is told.
    if (!usedBy.length) {
      await tx.update(onCallSchedules).set({ announcedUserId: null, nextCheckAt: included ? sql`now() + interval '1 hour'` : sql`now() + interval '5 minutes'` }).where(eq(onCallSchedules.id, schedule.id));
      return true;
    }
    // Who is really paged: people without access to any of these projects are passed over.
    const rotation = await loadRotation({ organizationId: schedule.organizationId, projectId: usedBy.map((project) => project.id) }, schedule.id, now, tx);
    const shift = rotation && onCallAt(rotation, now);
    // Someone else just handed them this shift: they must hear it, whatever they were told before.
    const [handedOver] = shift?.coverId
      ? await tx.select({ at: onCallOverrides.createdAt }).from(onCallOverrides).where(and(eq(onCallOverrides.id, shift.coverId), sql`${onCallOverrides.createdByUserId} IS DISTINCT FROM ${shift.userId}::uuid`)).limit(1)
      : [];
    // Not again soon after the last one: cover added and removed over and over must not flood anyone.
    const tell = async (kind: "shift" | "upcoming", userId: string, shiftEndsAt: Date, quietHours: number, since?: Date) => {
      const recent = await tx.selectDistinct({ at: onCallDeliveries.createdAt }).from(onCallDeliveries)
        .where(and(eq(onCallDeliveries.scheduleId, schedule.id), eq(onCallDeliveries.userId, userId), eq(onCallDeliveries.kind, kind), isNull(onCallDeliveries.shiftStartsAt), sql`${onCallDeliveries.status} IN ('pending', 'sent')`, sql`${onCallDeliveries.createdAt} > now() - make_interval(hours => ${quietHours})`)).limit(MAX_SHIFT_NOTICES);
      // Someone else was told it is theirs after that, or this person that it is not theirs any more: they must hear that they have it back.
      if (kind === "shift") {
        // A deleted account leaves its deliveries without a person.
        const [changed] = await tx.select({ at: onCallDeliveries.createdAt }).from(onCallDeliveries)
          .where(and(eq(onCallDeliveries.scheduleId, schedule.id), or(and(sql`${onCallDeliveries.userId} IS DISTINCT FROM ${userId}::uuid`, eq(onCallDeliveries.kind, kind)), and(eq(onCallDeliveries.userId, userId), eq(onCallDeliveries.kind, "removed"), sql`${onCallDeliveries.status} IN ('pending', 'sent')`)))).orderBy(desc(onCallDeliveries.createdAt)).limit(1);
        if (changed && (!since || changed.at > since)) since = changed.at;
      }
      const told = since ? recent.length >= MAX_SHIFT_NOTICES || recent.some(({ at }) => at > since) : recent.length > 0;
      if (told) return;
      const [person] = await listResponders(schedule.organizationId, [userId], tx);
      const project = person && usedBy.find((p) => canRespond(person, p.id));
      if (project) await tx.insert(onCallDeliveries).values(await messagesTo([userId], { organizationId: schedule.organizationId, projectId: project.id, kind, scheduleId: schedule.id, shiftEndsAt }, tx));
    };
    if (shift && shift.userId !== schedule.announced) await tell("shift", shift.userId, shift.endsAt, 1, handedOver?.at);
    // Pages go by project. Where the person above has no access someone else is paged, and hears it when their time begins.
    const told = new Set([shift?.userId]);
    for (const project of usedBy.length > 1 ? usedBy : []) {
      const paged = await loadRotation({ organizationId: schedule.organizationId, projectId: project.id }, schedule.id, now, tx);
      const own = paged && onCallAt(paged, now);
      if (!own || told.has(own.userId)) continue;
      told.add(own.userId);
      // Theirs already before this handover, for example as the only one with access: one notice is enough.
      const since = onCallAt(paged, new Date(own.startsAt.getTime() - 1))?.userId === own.userId ? new Date(0) : own.startsAt;
      const [heard] = await tx.select({ id: onCallDeliveries.id }).from(onCallDeliveries)
        .where(and(eq(onCallDeliveries.scheduleId, schedule.id), eq(onCallDeliveries.userId, own.userId), eq(onCallDeliveries.kind, "shift"), gte(onCallDeliveries.createdAt, since), sql`${onCallDeliveries.status} IN ('pending', 'sent')`)).limit(1);
      if (!heard && !(await toldOften(tx, schedule.id, own.userId, "shift"))) await tx.insert(onCallDeliveries).values(await messagesTo([own.userId], { organizationId: schedule.organizationId, projectId: project.id, kind: "shift", scheduleId: schedule.id, shiftStartsAt: now, shiftEndsAt: own.endsAt }, tx));
    }
    const next = rotation && shiftsBetween(rotation, shift?.endsAt ?? now, new Date(now.getTime() + DAY_MS)).find((s) => s.userId !== shift?.userId);
    if (next) await tell("upcoming", next.userId, next.endsAt, 24);
    // At least hourly, so a member who was deleted meanwhile does not leave the wrong person announced.
    const nextCheckAt = new Date(Math.min((shift?.endsAt ?? next?.startsAt)?.getTime() ?? Infinity, now.getTime() + 3_600_000));
    await tx.update(onCallSchedules).set({ announcedUserId: shift?.userId ?? null, nextCheckAt }).where(eq(onCallSchedules.id, schedule.id));
    return true;
  });
}

/** Drops messages nobody needs any more: acknowledged, resolved, reopened, or the project deleted. */
async function cancelStale() {
  await db.execute(sql`
    UPDATE on_call_deliveries d SET status = 'cancelled'
    FROM organization org WHERE org.id = d.organization_id AND d.status = 'pending' AND d.retry_at <= now()
      AND (NOT ${notInPendingOrganization(sql`org.id`)} OR EXISTS (SELECT 1 FROM projects p WHERE p.id = d.project_id AND p.status = 'deleted') OR (d.run_id IS NOT NULL AND NOT ${messageNeeded(sql`d.kind`, sql`d.run_id`)})
        OR (d.method = 'push' AND d.kind = 'page' AND d.position IS NOT NULL AND NOT EXISTS (SELECT 1 FROM on_call_runs r WHERE r.id = d.run_id AND ${stepStillRuns})))`);
}

const notIn = (ids: string[]) => ids.length ? sql`${onCallDeliveries.id} <> ALL(${`{${ids.join(",")}}`}::uuid[])` : undefined;

/** Tries one message after the other until one is claimed. Picked without a lock on its row: whoever holds a person's lock must find all their pages free. */
async function claimNext<T>(find: (tx: Tx, skip: SQL | undefined) => Promise<Delivery | undefined>, claim: (tx: Tx, seed: Delivery) => Promise<T | undefined>): Promise<T | undefined> {
  const tried: string[] = [];
  for (;;) {
    const result = await db.transaction(async (tx) => {
      const seed = await find(tx, notIn(tried));
      if (!seed) return { none: true as const };
      tried.push(seed.id);
      return { claimed: await claim(tx, seed) };
    });
    if ("none" in result) return undefined;
    if (result.claimed) return result.claimed;
  }
}

async function claimDelivery(lane: Lane): Promise<Batch | undefined> {
  const served = servedBy[lane];
  // Checked here too: someone may have acknowledged since the stale ones were dropped.
  const isDue = and(eq(onCallDeliveries.status, "pending"), lane === "phone" ? eq(onCallDeliveries.method, "push") : inArray(onCallDeliveries.method, ["email", "chat"]), sql`${onCallDeliveries.retryAt} <= now()`, sql`(${onCallDeliveries.runId} IS NULL OR ${messageNeeded(onCallDeliveries.kind, sql`${onCallDeliveries.runId}`, runStillNeeded)})`);
  // Organizations take turns, so many incidents in one do not delay another: the one served longest ago goes first.
  const turn = sql`array_position(${`{${served.join(",")}}`}::uuid[], ${onCallDeliveries.organizationId}) NULLS FIRST`;
  const batch = await claimNext<Batch>(
    async (tx, skip) => (await tx.select().from(onCallDeliveries).where(and(isDue, skip)).orderBy(turn, onCallDeliveries.retryAt).limit(1))[0],
    async (tx, seed) => {
      if (seed.kind === "page" && seed.userId && !isUpdate(seed)) return claimPages(tx, seed);
      if (isQuestion(seed)) return claimQuestions(tx, seed);
      if (seed.kind === "fallback" && seed.userId) return claimAdminMessages(tx, seed);
      // Channels, quiet updates, shift notices and tests always get their own message: this one, or the next that no other sender is taking.
      const due = tx.$with("due").as(tx.select({ id: onCallDeliveries.id }).from(onCallDeliveries)
        .where(and(isDue, sql`(${onCallDeliveries.kind} NOT IN ('page', 'fallback') OR ${onCallDeliveries.userId} IS NULL OR (${onCallDeliveries.kind} = 'page' AND ${onCallDeliveries.position} IS NULL))`, sql`NOT (${onCallDeliveries.kind} = 'test' AND ${onCallDeliveries.runId} IS NOT NULL)`)).orderBy(turn, onCallDeliveries.retryAt).limit(1).for("update", { skipLocked: true }));
      const pages = await tx.with(due).update(onCallDeliveries)
        .set({ attempts: sql`${onCallDeliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
        .where(sql`${onCallDeliveries.id} IN (SELECT id FROM ${due})`).returning();
      return pages.length ? { pages } : undefined;
    },
  );
  const organizationId = batch?.pages[0]!.organizationId;
  if (organizationId) servedBy[lane] = [...served.filter((id) => id !== organizationId), organizationId];
  return batch;
}

/** Claims a phone that rings again: its step still lasts and nobody has acknowledged. Claimed for the next minute too, so a ring that fails is simply followed by the next one. */
const claimRing = () => claimNext(
  async (tx, skip) => (await tx.select({ page: onCallDeliveries }).from(onCallDeliveries).innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId))
    .where(and(eq(onCallDeliveries.kind, "page"), sql`${onCallDeliveries.ringAt} <= now()`, eq(onCallRuns.status, "paging"), sql`${onCallRuns.position} = ${onCallDeliveries.position} + 1`, sql`${onCallRuns.nextStepAt} > now()`, runStillNeeded(sql`${onCallDeliveries.runId}`), skip))
    .orderBy(onCallDeliveries.ringAt).limit(1))[0]?.page,
  claimGroupRing,
);

/** Claims a person whose phones still show a page nobody has to answer any more, over all steps they were paged in. */
const claimHandled = () => {
  // One look covers all a person's alerts. Looking again for each one that must stay would keep their pages waiting.
  const looked: SQL[] = [];
  return claimNext(
    async (tx, skip) => (await tx.select().from(onCallDeliveries).where(and(isNotNull(onCallDeliveries.ringAt), sql`NOT ${messageNeeded(onCallDeliveries.kind, sql`${onCallDeliveries.runId}`)}`, skip, ...looked)).limit(1))[0],
    async (tx, seed) => {
      looked.push(sql`(${onCallDeliveries.projectId}, ${onCallDeliveries.userId}, ${onCallDeliveries.method}) IS DISTINCT FROM (${seed.projectId}::uuid, ${seed.userId}::uuid, ${seed.method})`);
      const pages = await claimHandledPages(tx, seed);
      return pages.length ? pages : undefined;
    },
  );
};

const logged = (work: Promise<void>, deliveryId?: string) => work.catch((error) => logger.error({ err: error, deliveryId }, "On-call phone alert failed"));

/** The next thing to send, new pages first. */
async function nextWork(lane: Lane): Promise<(() => Promise<unknown>) | undefined> {
  const batch = await claimDelivery(lane);
  if (batch) return () => deliver(batch);
  if (lane === "mail") return undefined;
  const ring = await claimRing();
  if (ring) return () => logged(ringAgain(ring.pages[0]!, ring.root).finally(async () => {
    // Someone may have acknowledged during a slow send: then the phone must be told again, after this ring.
    await db.update(onCallDeliveries).set({ ringAt: sql`now()` }).where(and(inArray(onCallDeliveries.id, ring.pages.map((page) => page.id)), sql`NOT ${runStillNeeded(sql`${onCallDeliveries.runId}`)}`));
  }), ring.pages[0]!.id);
  const handled = await claimHandled();
  return handled && (() => Promise.all(handled.map(({ page, root }) => logged(sendHandled(page, root), page.id))));
}

/** Messages this app is sending now, over all ticks: a tick stuck on slow sends must not let the next one double them. */
const sending = { mail: 0, phone: 0 };
/** Organizations this app sent for, the latest last. */
const servedBy: Record<Lane, string[]> = { mail: [], phone: [] };

/**
 * Sends everything that is due. Each sender takes the next message when it is done, so a slow one holds up only itself. Phones have their own senders: a mail server that hangs must not keep one from ringing.
 * It starts with one sender, and each one that finds a message starts the next: a tick with nothing due must not open a database connection for all of them.
 */
async function sendDue(lane: Lane, guarded: (work: () => Promise<unknown>) => Promise<unknown>) {
  const senders: Promise<void>[] = [];
  const start = () => {
    if (stopping || sending[lane] >= SENDERS[lane]) return;
    sending[lane] += 1;
    senders.push((async () => {
      try {
        for (let work: (() => Promise<unknown>) | undefined; !stopping; ) {
          await guarded(async () => { work = undefined; work = await nextWork(lane); });
          if (!work) return;
          start();
          await guarded(work);
        }
      } finally {
        sending[lane] -= 1;
      }
    })());
  };
  start();
  // Grows while it is read: a sender adds the next one before it ends.
  for (const sender of senders) await sender;
}

async function runHeld(runId: string): Promise<boolean> {
  const [run] = await db.select({ incidentId: onCallRuns.incidentId }).from(onCallRuns).where(eq(onCallRuns.id, runId)).limit(1);
  return Boolean(run && (await pagingHeld(run.incidentId, new Date())));
}

/** Drops a page that is too old, puts off one that maintenance holds now, and says whether this one goes out. */
async function mayGo(page: Delivery, batch: Batch): Promise<boolean> {
  const mine = ownClaim(page);
  if (!page.runId) {
    // A shift notice that waited while the plan ended: nobody is on call any more.
    if (page.kind === "test" || (await hasOnCall(page.organizationId))) return true;
    await db.update(onCallDeliveries).set({ status: "cancelled" }).where(mine);
    return false;
  }
  // Retries end within minutes, so one this old was held. It still goes out while its run may page.
  if (Date.now() - page.createdAt.getTime() >= MAX_AGE_DAYS * DAY_MS) {
    const [recent] = await db.execute(sql`SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id WHERE r.id = ${page.runId}::uuid AND ${runFresh}`);
    if (!recent) {
      await db.update(onCallDeliveries).set({ status: "cancelled" }).where(mine);
      return false;
    }
  }
  // Maintenance may have begun since the step. A page someone passes on goes out anyway, once. A held one is not new again, or it would go along with the next message.
  if ((page.attempts > 1 || !batch.passed) && (await runHeld(page.runId))) {
    await db.update(onCallDeliveries).set({ attempts: Math.max(page.attempts - 1, 1), retryAt: sql`now() + interval '1 minute'` }).where(mine);
    return false;
  }
  return true;
}

/** Sends one message, for one page or for several that go out together. */
async function deliver(batch: Batch): Promise<void> {
  // Nothing pages after the message to the admins, so that one is tried for as long as the incident is news.
  const lastResort = batch.pages[0]!.kind === "fallback";
  const claimed = batch.pages;
  const going: Delivery[] = [];
  let outcome: Awaited<ReturnType<typeof sendDelivery>> = "failed";
  let unreachable = false;
  try {
    for (const page of claimed) if (await mayGo(page, batch)) going.push(page);
    // Past the last attempt when earlier ones never finished (the app died each time).
    const spent = lastResort ? [] : going.filter((page) => page.attempts > MAX_ATTEMPTS);
    for (const page of spent) await saveOutcome(page, "failed", { retry: false, unreachable: false, joinedId: null });
    batch.pages = going.filter((page) => !spent.includes(page));
    // Refused for good (no such address or channel): trying again cannot help.
    if (batch.pages.length) outcome = await sendDelivery(batch.pages[0]!, batch);
  } catch (error) {
    unreachable = true;
    const [lead] = claimed;
    logger.error({ err: error, deliveryId: lead!.id }, "On-call message failed");
    if (claimed.some((page) => page.attempts === MAX_ATTEMPTS)) reportProblem("On-call message could not be sent", ["on-call-message-failed"], { deliveryId: lead!.id, kind: lead!.kind });
  }
  const tried = going.filter((page) => page.attempts <= MAX_ATTEMPTS || lastResort);
  // One transaction each, the page that sounded first: a crash in between makes the rest ring again, never disappear.
  const save = async (pages: Delivery[], result: typeof outcome, retry: boolean) => {
    for (const page of pages) await saveOutcome(page, result, { retry, unreachable, joinedId: joinedTo(batch, page, pages[0]!) });
  };
  if (outcome === "cancelled") await save(tried, "cancelled", false);
  else if (outcome === "sent") {
    await save(batch.pages, "sent", false);
    // Acknowledged, passed on or over since they were claimed: the message left them out.
    await save(tried.filter((page) => !batch.pages.includes(page)), "cancelled", false);
  } else {
    // An update that did not go out is not tried again: the phone rings instead.
    const again = unreachable && !isUpdate(claimed[0]!) ? tried.filter((page) => lastResort || page.attempts < MAX_ATTEMPTS) : [];
    await save(tried.filter((page) => !again.includes(page)), "failed", false);
    await save(again, "failed", true);
  }
  if (claimed[0]!.kind !== "page" || !claimed[0]!.userId || isUpdate(claimed[0]!)) return;
  batch.pages = outcome === "sent" ? batch.pages : claimed;
  await afterSend(batch, outcome === "sent").catch((error) => logger.error({ err: error, deliveryId: claimed[0]!.id }, "On-call pages that waited were not released; they go out when their wait ends"));
}

/** A failed write is only logged: the claim runs out and the message goes again, better twice than never. */
async function saveOutcome(delivery: Delivery, outcome: Awaited<ReturnType<typeof sendDelivery>>, { retry, unreachable, joinedId }: { retry: boolean; unreachable: boolean; joinedId: string | null }): Promise<void> {
  await db.transaction(async (tx) => {
    const mine = ownClaim(delivery);
    if (outcome === "cancelled") return void (await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(mine));
    // The run first, as its own statement: when two messages of one step fail together, the second sees the first as failed.
    const [run] = delivery.runId ? await tx.select().from(onCallRuns).where(eq(onCallRuns.id, delivery.runId)).for("update") : [];
    if (outcome === "sent") {
      // Passed on while it was being sent: that phone did ring, so it is told later who has it.
      await tx.update(onCallDeliveries).set({ ringAt: sql`'infinity'::timestamptz`, joinedId }).where(and(ownClaim(delivery, "cancelled"), eq(onCallDeliveries.method, "push"), sql`${onCallDeliveries.runId} IS NOT NULL`));
      const saved = await tx.update(onCallDeliveries).set({
        status: "sent", sentAt: sql`now()`, joinedId, severity: delivery.severity,
        // The admins' phones ring once, and an update does not. Those too are told later who has it.
        ...(delivery.method === "push" && run ? { ringAt: delivery.kind === "page" && delivery.position !== null ? ringAgainAt : sql`'infinity'::timestamptz` } : {}),
      }).where(mine).returning({ id: onCallDeliveries.id });
      // The wait is for an answer to this message, so it counts from now. Not when someone chose "Escalate now" meanwhile
      // (clock_timestamp: this transaction may have begun before theirs), or when someone else got the page of this step.
      if (saved.length && run && delivery.kind === "page" && delivery.position !== null) {
        const wait = run.steps[delivery.position % run.steps.length]!.waitMinutes;
        await tx.update(onCallRuns).set({ nextStepAt: waitFrom(wait) })
          .where(and(eq(onCallRuns.id, run.id), eq(onCallRuns.status, "paging"), eq(onCallRuns.position, delivery.position + 1), sql`${onCallRuns.nextStepAt} > clock_timestamp()`,
            sql`NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = ${run.id}::uuid AND d.position = ${delivery.position} AND d.status = 'sent' AND d.id <> ${delivery.id}::uuid)`,
            // Paged again after a reopen: that wait began with the first page. Written in the same transaction, so with the same time.
            sql`NOT EXISTS (SELECT 1 FROM sre_incident_timeline_events t JOIN on_call_deliveries d ON d.id = ${delivery.id}::uuid WHERE t.incident_id = ${run.incidentId}::uuid AND t.created_at = d.created_at AND t.event_data->>'again' = 'true')`));
      }
      return;
    }
    const saved = await tx.update(onCallDeliveries)
      .set(retry ? { retryAt: sql`now() + make_interval(secs => ${retrySeconds(delivery.attempts)})` } : {
        status: "failed", joinedId,
        // The push service was away, not the phone: keep ringing while the step lasts, so the phone wakes once it is back.
        ...(unreachable && run && delivery.method === "push" && delivery.kind === "page" ? { ringAt: ringAgainAt } : {}),
      })
      .where(mine).returning({ id: onCallDeliveries.id });
    if (saved.length && run && isUpdate(delivery)) await tx.update(onCallRuns).set({ nextStepAt: sql`now()` }).where(and(eq(onCallRuns.id, run.id), eq(onCallRuns.status, "paging"), eq(onCallRuns.position, 0)));
    if (!saved.length || !run || (delivery.position === null && delivery.kind !== "fallback")) return;
    // The timeline said this person was paged. Once per message, also for one that is still tried. A phone comes on top of the email, which has its own note.
    if (delivery.method !== "push" && (retry ? delivery.attempts === MAX_ATTEMPTS : delivery.attempts <= MAX_ATTEMPTS || delivery.kind === "page")) {
      await note(tx, run.incidentId, {
        state: "failed", retrying: retry, ...(delivery.userId ? { assigneeUserId: delivery.userId } : {}), ...(delivery.channelId ? { channels: [{ providerId: delivery.channelId }] } : {}),
      });
    }
    if (retry || delivery.position === null) return;
    // Nobody got this step, so waiting for an answer is pointless. Not when another message of the step is out or on its way.
    await tx.execute(sql`
      UPDATE on_call_runs SET next_step_at = least(next_step_at, now())
      WHERE id = ${run.id}::uuid AND status = 'paging' AND position = ${delivery.position + 1}
        AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = on_call_runs.id AND d.position = ${delivery.position} AND d.status IN ('pending', 'sent'))`);
  }).catch((error) => logger.error({ err: error, deliveryId: delivery.id }, "On-call message outcome could not be saved; it may be sent again"));
}

let stopping = false;

/** One pass: open, end and advance runs, announce shifts, then send. `beforeSending`: from here on another pass may start. */
export async function onCallTick(beforeSending?: () => void): Promise<void> {
  const errors: unknown[] = [];
  const guarded = async (work: () => Promise<unknown>) => { try { return await work(); } catch (error) { errors.push(error); return false; } };
  await guarded(openRuns);
  await guarded(endRuns);
  // The questions first: a run they start again takes its first step now.
  for (const next of [askNext, takeStep]) {
    const taken: string[] = [];
    // A run that keeps failing is skipped for the rest of the tick, so it cannot block the others.
    for (let failures = 0; !stopping && failures < 20 && taken.length < MAX_PER_TICK; ) {
      const before = taken.length;
      if (await guarded(() => next(taken))) continue;
      if (taken.length === before) break;
      failures += 1;
    }
  }
  for (let n = 0; !stopping && n < MAX_PER_TICK && (await guarded(announceShift)); n += 1);
  await guarded(cancelStale);
  await guarded(releaseEmails);
  beforeSending?.();
  await Promise.all([sendDue("mail", guarded), sendDue("phone", guarded), guarded(() => makeCalls(() => stopping))]);
  if (errors.length) throw errors[0];
}

/** The run paging for this incident now, locked; undefined when it has ended, someone acknowledged, or belongs to another project. */
async function lockRun(tx: Tx, scope: OnCallScope, incidentId: string, extra?: SQL) {
  const [run] = await tx.select().from(onCallRuns)
    .where(and(eq(onCallRuns.incidentId, incidentId), eq(onCallRuns.organizationId, scope.organizationId), eq(onCallRuns.projectId, scope.projectId), eq(onCallRuns.status, "paging"), extra))
    .for("update");
  const state = run && await lockIfNeeded(tx, run.id);
  return state && (!state.held || state.fresh) ? run : undefined;
}

/** What the person saw when they stepped in: the run and `position` of `incidentPaging`. Either may be left out. */
export type ShownPaging = { runId?: string; position?: number };
/** Whether the run is still at the step they saw. Before its first step `incidentPaging` shows 0, also after a restart. */
const stillShown = ({ runId, position }: ShownPaging) => and(
  runId ? eq(onCallRuns.id, runId) : undefined,
  position === undefined ? undefined : sql`CASE WHEN ${onCallRuns.position} > ${onCallRuns.firstPosition} THEN ${onCallRuns.position} ELSE 0 END = ${position}`,
);

/** Moves on to the next step now. `position` is the one the caller saw, so a second click or the timer cannot skip a step. Not before the first step went out. */
export async function escalateRun(scope: OnCallScope, incidentId: string, position: number, runId?: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const run = await lockRun(tx, scope, incidentId, and(stillShown({ runId }), eq(onCallRuns.position, position), gt(onCallRuns.position, onCallRuns.firstPosition), sql`${onCallRuns.nextStepAt} > now()`));
    if (!run) return false;
    // Someone chose not to wait, not for a page on its way either.
    await tx.update(onCallRuns).set({ nextStepAt: sql`now() - ${FIRST_PAGE_WAIT}` }).where(eq(onCallRuns.id, run.id));
    await note(tx, incidentId, { state: "escalated_now" }, scope.userId);
    return true;
  });
}

/** Pages one more person and starts the current wait again. "already" when this step paged them before. False too when paging is no longer at the step `shown`. */
export async function passRun(scope: OnCallScope, incidentId: string, userId: string, shown: ShownPaging = {}): Promise<boolean | "already"> {
  if (!isUuid(userId)) return false;
  return db.transaction(async (tx) => {
    const run = await lockRun(tx, scope, incidentId, stillShown(shown));
    if (!run || !(await pageablePerson(scope.organizationId, scope.projectId, userId, tx))) return false;
    // Told without an alarm, and passed on: this page takes the place of the step they were told for, so it rings again and the next step follows.
    const quiet = run.position === 0 && (await tx.update(onCallDeliveries).set({ status: sql`CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END` })
      .where(and(eq(onCallDeliveries.runId, run.id), isNull(onCallDeliveries.position), isNotNull(onCallDeliveries.userId))).returning({ id: onCallDeliveries.id })).length > 0;
    if (quiet) await lockSchedules(tx, run);
    const position = quiet ? ((await firstStep(tx, run, new Date()))?.index ?? 0) : Math.max(run.position - 1, run.firstPosition);
    if (await alreadyPaged(tx, run.id, position, userId)) {
      // They passed it on earlier and now get it back: their phone rings again.
      const back = await tx.update(onCallDeliveries).set({ ringAt: sql`now()` })
        .where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.position, position), eq(onCallDeliveries.userId, userId), sql`${onCallDeliveries.ringAt} = 'infinity'`)).returning({ id: onCallDeliveries.id });
      // Their first push may never have gone out: it starts again.
      const again = await tx.update(onCallDeliveries).set({ status: "pending", attempts: 0, createdAt: sql`now()`, retryAt: sql`now()`, ringAt: null })
        .where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.position, position), eq(onCallDeliveries.userId, userId), eq(onCallDeliveries.method, "push"), eq(onCallDeliveries.status, "cancelled"))).returning({ id: onCallDeliveries.id });
      if (!back.length && !again.length) return "already";
    } else {
      await tx.insert(onCallDeliveries).values(await messagesTo([userId], { organizationId: run.organizationId, projectId: run.projectId, runId: run.id, kind: "page", position }, tx));
    }
    // Whoever passed it on is done: their phone stops ringing, and is told later who has it.
    await tx.update(onCallDeliveries).set({ ringAt: sql`'infinity'::timestamptz` }).where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.userId, scope.userId), ne(onCallDeliveries.userId, userId), sql`${onCallDeliveries.ringAt} IS NOT NULL`));
    await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.userId, scope.userId), ne(onCallDeliveries.userId, userId), eq(onCallDeliveries.method, "push"), eq(onCallDeliveries.status, "pending")));
    const wait = run.steps[position % run.steps.length]!.waitMinutes;
    if (quiet) await tx.update(onCallRuns).set({ position: position + 1, nextStepAt: waitFrom(wait) }).where(eq(onCallRuns.id, run.id));
    // Before the first step (held for maintenance) that step stays due, so the policy's own person is still paged.
    // So does the next one when someone just chose "Escalate now".
    const [escalated] = await tx.select({ id: sreIncidentTimelineEvents.id }).from(sreIncidentTimelineEvents)
      .where(and(eq(sreIncidentTimelineEvents.incidentId, incidentId), gte(sreIncidentTimelineEvents.createdAt, run.nextStepAt), sql`${sreIncidentTimelineEvents.eventData}->>'state' = 'escalated_now'`)).limit(1);
    if (run.position > run.firstPosition && !escalated) await tx.update(onCallRuns).set({ nextStepAt: waitFrom(wait) }).where(eq(onCallRuns.id, run.id));
    await note(tx, incidentId, { state: "passed", assigneeUserId: userId }, scope.userId);
    return true;
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
let current: { startedAt: number } | undefined;
const unfinished = new Set<Promise<void>>();

/** Call before anything at boot that waits for Redis. */
export function startOnCallTimer() {
  if (timer) return;
  stopping = false;
  timer = setInterval(() => {
    // Slow sends hold up no pass; one stuck before them must not stop paging in this app for good.
    if (current && Date.now() - current.startedAt < LEASE_SECONDS * 1000) return;
    const tick = { startedAt: Date.now() };
    current = tick;
    const release = () => { if (current === tick) current = undefined; };
    const done = onCallTick(release)
      .catch((error) => {
        logger.error({ err: error }, "On-call tick failed");
        reportProblem("On-call paging failed", ["on-call-tick-failed"], {});
      })
      .finally(() => {
        unfinished.delete(done);
        release();
      });
    unfinished.add(done);
  }, TICK_MS);
  timer.unref?.();
  // At once: the shared shutdown first waits for other work, and pages taken meanwhile could be cut off and sent twice.
  process.once("SIGTERM", () => void stopOnCallTimer());
}

export async function stopOnCallTimer() {
  if (timer) clearInterval(timer);
  timer = undefined;
  stopping = true;
  await Promise.allSettled(unfinished);
}
