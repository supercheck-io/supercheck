/**
 * Pages people about unacknowledged incidents. Runs every 15 seconds in every app replica and needs only Postgres, so a
 * page survives a restart and a Redis outage. The incident row decides: any incident that qualifies and has no run gets
 * one, so no code that opens an incident has to remember to page. A step and its messages are saved together before
 * anything is sent; a message is marked sent after the send, so a crash can repeat one but never lose it.
 */
import { and, desc, eq, gt, gte, isNull, ne, sql, type SQL } from "drizzle-orm";

import { onCallDeliveries, onCallOverrides, onCallRuns, onCallSchedules, organization, sreIncidentTimelineEvents, type EscalationStep } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { createLogger } from "@/lib/logger/index";
import { reportProblem } from "@/lib/sentry-lazy";
import { listProjectAdmins } from "@/lib/sre/incident-watchers";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

import { loadRotation } from "./load-rotation";
import { claimPages, LEASE_SECONDS, lockPerson, rememberUpgrade, rootOf, setGroupRing, type Batch } from "./page-group";
import { ringAgain, sendDelivery, sendHandled } from "./page-send";
import { canRespond, listResponders, messagesTo, pageablePerson } from "./people";
import { pagingHeld } from "./held";
import { onCallAt, shiftsBetween } from "./rotation";
import { projectsUsing } from "./schedule-use";
import { incidentsToPage, MAX_AGE_DAYS, openedAt, runFresh, runStillNeeded, stepHeld, stepStillRuns, stillNeeded } from "./still-needed";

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
const retrySeconds = (attempts: number) => Math.min(15 * 2 ** (attempts - 1), 300);
/** Messages one app sends at the same time. No more than the mail pool has connections: one waiting there would time out here and still go out later. */
const SENDERS = { mail: 5, phone: 10 };
type Lane = keyof typeof SENDERS;
/** A phone rings about once a minute: the timer looks every 15 seconds. */
const ringAgainAt = sql`now() + interval '50 seconds'`;
/** Runs one tick opens, steps it takes and schedules it looks at, so a flood of incidents does not hold back the messages already waiting. */
const MAX_PER_TICK = 200;

/** Opens a run for every incident that should page and has none in this open period. */
async function openRuns() {
  await db.execute(sql`
    INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, policy_id, steps, repeat_count)
    SELECT uuidv7(), i.organization_id, i.project_id, i.id, ${openedAt}, ep.id, ep.steps, ep.repeat_count
    ${incidentsToPage}
    ORDER BY ${openedAt} LIMIT ${MAX_PER_TICK}
    ON CONFLICT (incident_id, opened_at) DO NOTHING`);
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
  const [row] = await tx.execute<{ held: boolean; fresh: boolean }>(sql`
    SELECT ${stepHeld} AS held, ${runFresh} AS fresh FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
    WHERE r.id = ${runId}::uuid AND ${stillNeeded} FOR SHARE OF i`);
  return row;
}

type Target = { userId?: string | null; channelId?: string; scheduleId?: string; reachable: boolean };

async function resolveTarget(tx: Tx, run: Run, step: EscalationStep, now: Date): Promise<Target> {
  // A disabled or deleted channel fails when it is sent, which moves the page on.
  if (step.targetType === "channel") return { channelId: step.targetId, reachable: true };
  let userId: string | null = step.targetId;
  if (step.targetType === "schedule") {
    const rotation = await loadRotation(run, step.targetId, now, tx);
    userId = rotation && (onCallAt(rotation, now)?.userId ?? null);
    // Whoever the schedule names can be paged: it passes over people who lost access.
    return { userId, scheduleId: rotation ? step.targetId : undefined, reachable: Boolean(userId) };
  }
  const person = await pageablePerson(run.organizationId, run.projectId, userId, tx);
  return { userId, reachable: Boolean(person) };
}

const note = (tx: Tx, incidentId: string, data: Record<string, unknown>, actorUserId?: string) =>
  tx.insert(sreIncidentTimelineEvents).values({
    incidentId, eventType: "notification", actorType: actorUserId ? "user" : "system", actorUserId, eventData: { kind: "on_call", ...data },
  });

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

/** Takes the next step of one due run: pages its target, or the first later one that reaches someone. False when none is due. */
async function takeStep(skip: string[]): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [due] = await tx
      .select()
      .from(onCallRuns)
      .where(and(eq(onCallRuns.status, "paging"), sql`${onCallRuns.nextStepAt} <= now()`, skip.length ? sql`${onCallRuns.id} <> ALL(${`{${skip.join(",")}}`}::uuid[])` : undefined))
      .orderBy(onCallRuns.nextStepAt)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return false;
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

    const ids = { organizationId: due.organizationId, projectId: due.projectId, runId: due.id };
    if (state.held && !state.fresh) {
      await tx.update(onCallRuns).set({ status: "stopped", endedAt: sql`now()` }).where(eq(onCallRuns.id, due.id));
      await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(and(eq(onCallDeliveries.runId, due.id), eq(onCallDeliveries.status, "pending")));
      // A cancelled page without a step explains the stop even when no message ever went out.
      await tx.insert(onCallDeliveries).values({ ...ids, kind: "page", method: "email", status: "cancelled" });
      await note(tx, due.incidentId, { state: "hold_expired" });
      return true;
    }
    const last = due.steps.length * (due.repeatCount + 1);
    for (let position = due.position, tried = 0; position < last && tried < due.steps.length; position += 1, tried += 1) {
      const step = due.steps[position % due.steps.length]!;
      const target = await resolveTarget(tx, due, step, now);
      const userId = await existing(tx, "user", target.userId);
      const channelId = await existing(tx, "notification_providers", target.channelId);
      const reachable = target.reachable && Boolean(userId ?? channelId);
      // Someone passed the held page to this same person already.
      if (!(reachable && userId && (await alreadyPaged(tx, due.id, position, userId)))) {
        const message = { ...ids, kind: "page" as const, position, scheduleId: target.scheduleId };
        await tx.insert(onCallDeliveries).values(
          reachable && userId ? await messagesTo([userId], message, tx)
            : [{ ...message, userId, channelId, method: step.targetType === "channel" ? "chat" : "email", status: reachable ? "pending" : "nobody" }],
        );
        await note(tx, due.incidentId, { state: reachable ? "paged" : "nobody", step: (position % due.steps.length) + 1, ...(userId ? { assigneeUserId: userId } : {}), ...(channelId ? { channels: [{ providerId: channelId }] } : {}) });
      }
      if (!reachable) continue;
      await tx.update(onCallRuns).set({ position: position + 1, nextStepAt: sql`now() + make_interval(mins => ${step.waitMinutes})` }).where(eq(onCallRuns.id, due.id));
      return true;
    }

    // Nobody acknowledged, or no step reaches anyone.
    const admins = await listProjectAdmins(due.organizationId, due.projectId, tx);
    await tx.insert(onCallDeliveries).values(
      admins.length
        ? await messagesTo(admins.map(({ id }) => id), { ...ids, kind: "fallback", position: last }, tx)
        : [{ ...ids, kind: "fallback" as const, position: last, method: "email" as const, status: "nobody" as const }],
    );
    await note(tx, due.incidentId, { state: "exhausted", emailed: admins.length });
    await tx.update(onCallRuns).set({ status: "exhausted", position: last, endedAt: sql`now()` }).where(eq(onCallRuns.id, due.id));
    return true;
  });
}

/** Tells people when their shift starts, and the next one up to a day before. */
async function announceShift(): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [schedule] = await tx
      .select({ id: onCallSchedules.id, organizationId: onCallSchedules.organizationId, announced: onCallSchedules.announcedUserId })
      .from(onCallSchedules)
      .innerJoin(organization, eq(organization.id, onCallSchedules.organizationId))
      .where(and(sql`${onCallSchedules.nextCheckAt} <= now()`, notInPendingOrganization(organization.id)))
      .orderBy(onCallSchedules.nextCheckAt)
      .limit(1)
      .for("update", { of: onCallSchedules, skipLocked: true });
    if (!schedule) return false;
    const now = new Date();
    const usedBy = await projectsUsing(schedule.organizationId, [schedule.id], tx);
    // Being on call means nothing until a policy pages the schedule. Whoever it is then is told.
    if (!usedBy.length) {
      await tx.update(onCallSchedules).set({ announcedUserId: null, nextCheckAt: sql`now() + interval '1 hour'` }).where(eq(onCallSchedules.id, schedule.id));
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
      // Someone else was told it is theirs after that: this person must hear that they have it back.
      if (kind === "shift") {
        const [other] = await tx.select({ at: onCallDeliveries.createdAt }).from(onCallDeliveries)
          .where(and(eq(onCallDeliveries.scheduleId, schedule.id), ne(onCallDeliveries.userId, userId), eq(onCallDeliveries.kind, kind))).orderBy(desc(onCallDeliveries.createdAt)).limit(1);
        if (other && (!since || other.at > since)) since = other.at;
      }
      const told = since ? recent.length >= MAX_SHIFT_NOTICES || recent.some(({ at }) => at > since) : recent.length > 0;
      if (told) return;
      const [person] = await listResponders(schedule.organizationId, [userId], tx);
      const project = person && usedBy.find((p) => canRespond(person, p.id));
      if (project) await tx.insert(onCallDeliveries).values(await messagesTo([userId], { organizationId: schedule.organizationId, projectId: project.id, kind, scheduleId: schedule.id, shiftEndsAt }, tx));
    };
    if (shift && shift.userId !== schedule.announced) await tell("shift", shift.userId, shift.endsAt, 1, handedOver?.at);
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
      AND (NOT ${notInPendingOrganization(sql`org.id`)} OR EXISTS (SELECT 1 FROM projects p WHERE p.id = d.project_id AND p.status = 'deleted') OR (d.run_id IS NOT NULL AND NOT ${runStillNeeded(sql`d.run_id`)})
        OR (d.method = 'push' AND d.kind = 'page' AND NOT EXISTS (SELECT 1 FROM on_call_runs r WHERE r.id = d.run_id AND ${stepStillRuns})))`);
}

async function claimDelivery(lane: Lane): Promise<Batch | undefined> {
  const served = servedBy[lane];
  for (;;) {
    const batch = await db.transaction(async (tx) => {
      // Pick without locking a row: every replica must take the person lock first.
      const [seed] = await tx.select().from(onCallDeliveries)
        .where(and(eq(onCallDeliveries.status, "pending"), lane === "phone" ? eq(onCallDeliveries.method, "push") : ne(onCallDeliveries.method, "push"),
          sql`${onCallDeliveries.retryAt} <= now()`, sql`(${onCallDeliveries.runId} IS NULL OR ${runStillNeeded(sql`${onCallDeliveries.runId}`)})`,
          sql`(${onCallDeliveries.kind} <> 'page' OR ${onCallDeliveries.method} <> 'push' OR EXISTS (
            SELECT 1 FROM on_call_runs r WHERE r.id = ${onCallDeliveries.runId} AND r.status = 'paging' AND ${onCallDeliveries.position} >= r.position - 1))`))
        .orderBy(sql`array_position(${`{${served.join(",")}}`}::uuid[], ${onCallDeliveries.organizationId}) NULLS FIRST`, onCallDeliveries.retryAt)
        .limit(1);
      if (!seed) return null;
      if (seed.kind === "page" && seed.userId && seed.method !== "chat") return claimPages(tx, seed);
      const pages = await tx.update(onCallDeliveries)
        .set({ attempts: sql`${onCallDeliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
        .where(and(eq(onCallDeliveries.id, seed.id), eq(onCallDeliveries.status, "pending"), sql`${onCallDeliveries.retryAt} <= now()`)).returning();
      return pages.length ? { pages } : undefined;
    });
    if (batch === null) return;
    if (!batch) continue;
    const org = batch.pages[0]!.organizationId;
    servedBy[lane] = [...served.filter((id) => id !== org), org];
    return batch;
  }
}

async function claimPhone(handled: boolean) {
  return db.transaction(async (tx) => {
    const due = handled ? sql`${onCallDeliveries.ringAt} IS NOT NULL AND NOT ${runStillNeeded(sql`${onCallDeliveries.runId}`)}`
      : and(eq(onCallDeliveries.method, "push"), sql`${onCallDeliveries.ringAt} <= now()`, eq(onCallRuns.status, "paging"),
        sql`${onCallRuns.position} = ${onCallDeliveries.position} + 1`, sql`${onCallRuns.nextStepAt} > now()`, runStillNeeded(sql`${onCallDeliveries.runId}`));
    const [row] = await tx.select({ page: onCallDeliveries }).from(onCallDeliveries)
      .innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId)).where(due).orderBy(onCallDeliveries.ringAt).limit(1);
    if (!row) return;
    const { page } = row;
    await lockPerson(tx, page);
    const [current] = await tx.select({ id: onCallDeliveries.id }).from(onCallDeliveries)
      .innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId)).where(and(eq(onCallDeliveries.id, page.id), due));
    if (!current) return;
    if (page.kind === "page" && page.status === "sent" && page.userId) {
      const root = await rootOf(tx, page);
      await setGroupRing(tx, page, root, handled);
      return { page, root };
    }
    await tx.update(onCallDeliveries).set({ ringAt: handled ? null : ringAgainAt }).where(eq(onCallDeliveries.id, page.id));
    return { page, root: undefined };
  });
}

const logged = (work: Promise<void>, deliveryId?: string) => work.catch((error) => logger.error({ err: error, deliveryId }, "On-call phone alert failed"));

/** The next thing to send, new pages first. */
async function nextWork(lane: Lane): Promise<(() => Promise<unknown>) | undefined> {
  const delivery = await claimDelivery(lane);
  if (delivery) return () => deliver(delivery);
  if (lane === "mail") return undefined;
  const repeat = await claimPhone(false);
  const page = repeat?.page;
  if (page) return () => logged(ringAgain(page, repeat.root).finally(async () => {
    // Someone may have acknowledged during a slow send: then the phone must be told again, after this ring.
    await db.update(onCallDeliveries).set({ ringAt: sql`now()` }).where(and(eq(onCallDeliveries.id, page.id), sql`NOT ${runStillNeeded(sql`${page.runId}::uuid`)}`));
  }), page.id);
  const handled = await claimPhone(true);
  return handled && (() => logged(sendHandled(handled.page, handled.root)));
}

/** Messages this app is sending now, over all ticks: a tick stuck on slow sends must not let the next one double them. */
const sending = { mail: 0, phone: 0 };
/** Organizations this app sent for, the latest last. */
const servedBy: Record<Lane, string[]> = { mail: [], phone: [] };

/** Sends everything that is due. Each sender takes the next message when it is done, so a slow one holds up only itself. Phones have their own senders: a mail server that hangs must not keep one from ringing. */
async function sendDue(lane: Lane, guarded: (work: () => Promise<unknown>) => Promise<unknown>) {
  const senders: Promise<void>[] = [];
  while (!stopping && sending[lane] < SENDERS[lane]) {
    sending[lane] += 1;
    senders.push((async () => {
      try {
        for (let work: (() => Promise<unknown>) | undefined; !stopping; ) {
          await guarded(async () => { work = undefined; work = await nextWork(lane); });
          if (!work) return;
          await work();
        }
      } finally {
        sending[lane] -= 1;
      }
    })());
  }
  await Promise.all(senders);
}

async function runHeld(runId: string): Promise<boolean> {
  const [run] = await db.select({ incidentId: onCallRuns.incidentId }).from(onCallRuns).where(eq(onCallRuns.id, runId)).limit(1);
  return Boolean(run && (await pagingHeld(run.incidentId, new Date())));
}

async function deliver(batch: Batch): Promise<void> {
  const pages: Delivery[] = [];
  for (const page of batch.pages) {
    const mine = and(eq(onCallDeliveries.id, page.id), eq(onCallDeliveries.status, "pending"));
    if (page.runId && Date.now() - page.createdAt.getTime() >= MAX_AGE_DAYS * DAY_MS) {
      await db.update(onCallDeliveries).set({ status: "cancelled" }).where(mine);
    } else if (page.runId && (page.attempts > 1 || page.joinedId) && await runHeld(page.runId)) {
      await db.update(onCallDeliveries).set({ attempts: page.attempts - 1, retryAt: sql`now() + interval '1 minute'` }).where(mine);
    } else {
      pages.push(page);
    }
  }
  const [lead] = pages;
  if (!lead) return;
  let outcome: Awaited<ReturnType<typeof sendDelivery>> = "failed";
  let unreachable = false;
  try {
    if (lead.kind === "fallback" || lead.attempts <= MAX_ATTEMPTS) {
      outcome = await sendDelivery(lead, { ...batch, pages });
    }
  } catch (error) {
    unreachable = true;
    logger.error({ err: error, deliveryId: lead.id }, "On-call message failed");
    if (lead.attempts === MAX_ATTEMPTS) reportProblem("On-call message could not be sent", ["on-call-message-failed"], { deliveryId: lead.id, kind: lead.kind });
  }
  await db.transaction(async (tx) => {
    if (lead.kind === "page" && lead.userId) await lockPerson(tx, lead);
    if (outcome === "sent" && batch.root && !batch.quiet) await rememberUpgrade(tx, lead, batch.root);
    // Both methods can finish together. Lock the runs in the same order.
    for (const delivery of [...pages].sort((a, b) => (a.runId ?? "").localeCompare(b.runId ?? ""))) {
      const joinedId = delivery.joinedId ?? (batch.quiet ? batch.anchor : delivery === lead ? null : lead.id);
      const retry = (unreachable || pages.length > 1) && (delivery.kind === "fallback" || delivery.attempts < MAX_ATTEMPTS);
      if (outcome === "cancelled" && delivery !== lead) {
        await tx.update(onCallDeliveries).set({ retryAt: sql`now()`, attempts: delivery.attempts - 1 })
          .where(and(eq(onCallDeliveries.id, delivery.id), eq(onCallDeliveries.status, "pending")));
        continue;
      }
      await saveOutcome(tx, { ...delivery, joinedId: joinedId ?? null }, outcome, retry, unreachable);
    }
    if (outcome === "sent" && batch.root && !batch.quiet && lead.method === "push") await setGroupRing(tx, lead, batch.root, false);
  }).catch((error) => logger.error({ err: error, deliveryId: lead.id }, "On-call message outcome could not be saved; it may be sent again"));
}

async function saveOutcome(tx: Tx, delivery: Delivery, outcome: Awaited<ReturnType<typeof sendDelivery>>, retry: boolean, unreachable: boolean) {
  const mine = and(eq(onCallDeliveries.id, delivery.id), eq(onCallDeliveries.status, "pending"), eq(onCallDeliveries.attempts, delivery.attempts));
  if (outcome === "cancelled") return void (await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(mine));
  // The run first, as its own statement: when two messages of one step fail together, the second sees the first as failed.
  const [run] = delivery.runId ? await tx.select().from(onCallRuns).where(eq(onCallRuns.id, delivery.runId)).for("update") : [];
  if (outcome === "sent") {
    // Passed on while it was being sent: that phone did ring, so it is told later who has it.
    await tx.update(onCallDeliveries).set({ ringAt: sql`'infinity'::timestamptz` }).where(and(eq(onCallDeliveries.id, delivery.id), eq(onCallDeliveries.status, "cancelled"), eq(onCallDeliveries.method, "push"), sql`${onCallDeliveries.runId} IS NOT NULL`));
    const saved = await tx.update(onCallDeliveries).set({
      status: "sent", sentAt: sql`now()`, joinedId: delivery.joinedId, severity: delivery.severity,
      // The admins' phones ring once. Theirs too are told later who has it.
      ...(delivery.method === "push" && run ? { ringAt: delivery.kind === "page" ? ringAgainAt : sql`'infinity'::timestamptz` } : {}),
    }).where(mine).returning({ id: onCallDeliveries.id });
    // The wait is for an answer to this message, so it counts from now. Not when someone chose "Escalate now" meanwhile
    // (clock_timestamp: this transaction may have begun before theirs), or when someone else got the page of this step.
    if (saved.length && run && delivery.kind === "page" && delivery.position !== null) {
      const wait = run.steps[delivery.position % run.steps.length]!.waitMinutes;
      await tx.update(onCallRuns).set({ nextStepAt: sql`now() + make_interval(mins => ${wait})` })
        .where(and(eq(onCallRuns.id, run.id), eq(onCallRuns.status, "paging"), eq(onCallRuns.position, delivery.position + 1), sql`${onCallRuns.nextStepAt} > clock_timestamp()`,
          sql`NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = ${run.id}::uuid AND d.position = ${delivery.position} AND d.status = 'sent' AND d.id <> ${delivery.id}::uuid)`));
    }
    return;
  }
  const saved = await tx.update(onCallDeliveries)
    .set(retry ? { retryAt: sql`now() + make_interval(secs => ${retrySeconds(delivery.attempts)})` } : {
      status: "failed",
      // The push service was away, not the phone: keep ringing while the step lasts, so the phone wakes once it is back.
      ...(unreachable && run && delivery.method === "push" && delivery.kind === "page" ? { ringAt: ringAgainAt } : {}),
    })
    .where(mine).returning({ id: onCallDeliveries.id });
  if (!saved.length || !run || delivery.position === null) return;
  // The timeline said this person was paged. Once per message, also for one that is still tried. A phone comes on top of the email, which has its own note.
  if (delivery.method !== "push" && (retry ? delivery.attempts === MAX_ATTEMPTS : delivery.attempts <= MAX_ATTEMPTS || delivery.kind === "page")) {
    await note(tx, run.incidentId, {
      state: "failed", retrying: retry, ...(delivery.userId ? { assigneeUserId: delivery.userId } : {}), ...(delivery.channelId ? { channels: [{ providerId: delivery.channelId }] } : {}),
    });
  }
  if (retry) return;
  // Nobody got this step, so waiting for an answer is pointless. Not when another message of the step is out or on its way.
  await tx.execute(sql`
    UPDATE on_call_runs SET next_step_at = least(next_step_at, now())
    WHERE id = ${run.id}::uuid AND status = 'paging' AND position = ${delivery.position + 1}
      AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = on_call_runs.id AND d.position = ${delivery.position} AND d.status IN ('pending', 'sent'))`);
}

let stopping = false;

/** One pass: open, end and advance runs, announce shifts, then send. `beforeSending`: from here on another pass may start. */
export async function onCallTick(beforeSending?: () => void): Promise<void> {
  const errors: unknown[] = [];
  const guarded = async (work: () => Promise<unknown>) => { try { return await work(); } catch (error) { errors.push(error); return false; } };
  await guarded(openRuns);
  await guarded(endRuns);
  const taken: string[] = [];
  // A run that keeps failing is skipped for the rest of the tick, so it cannot block the others.
  for (let failures = 0; !stopping && failures < 20 && taken.length < MAX_PER_TICK; ) {
    const before = taken.length;
    if (await guarded(() => takeStep(taken))) continue;
    if (taken.length === before) break;
    failures += 1;
  }
  for (let n = 0; !stopping && n < MAX_PER_TICK && (await guarded(announceShift)); n += 1);
  await guarded(cancelStale);
  beforeSending?.();
  await Promise.all([sendDue("mail", guarded), sendDue("phone", guarded)]);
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

/** Moves on to the next step now. `position` is the one the caller saw, so a second click or the timer cannot skip a step. Not before the first step went out. */
export async function escalateRun(scope: OnCallScope, incidentId: string, position: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const run = await lockRun(tx, scope, incidentId, and(eq(onCallRuns.position, position), gt(onCallRuns.position, 0), sql`${onCallRuns.nextStepAt} > now()`));
    if (!run) return false;
    await tx.update(onCallRuns).set({ nextStepAt: sql`now()` }).where(eq(onCallRuns.id, run.id));
    await note(tx, incidentId, { state: "escalated_now" }, scope.userId);
    return true;
  });
}

/** Pages one more person and starts the current wait again. "already" when this step paged them before. */
export async function passRun(scope: OnCallScope, incidentId: string, userId: string): Promise<boolean | "already"> {
  if (!isUuid(userId)) return false;
  return db.transaction(async (tx) => {
    const run = await lockRun(tx, scope, incidentId);
    if (!run || !(await pageablePerson(scope.organizationId, scope.projectId, userId, tx))) return false;
    const position = Math.max(run.position - 1, 0);
    if (await alreadyPaged(tx, run.id, position, userId)) {
      // They passed it on earlier and now get it back: their phone rings again.
      const back = await tx.update(onCallDeliveries).set({ ringAt: sql`now()` })
        .where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.position, position), eq(onCallDeliveries.userId, userId), sql`${onCallDeliveries.ringAt} = 'infinity'`)).returning({ id: onCallDeliveries.id });
      // Their first push may never have gone out: it starts again.
      const again = await tx.update(onCallDeliveries).set({ status: "pending", attempts: 0, retryAt: sql`now()`, ringAt: null })
        .where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.position, position), eq(onCallDeliveries.userId, userId), eq(onCallDeliveries.method, "push"), eq(onCallDeliveries.status, "cancelled"))).returning({ id: onCallDeliveries.id });
      if (!back.length && !again.length) return "already";
    } else {
      await tx.insert(onCallDeliveries).values(await messagesTo([userId], { organizationId: run.organizationId, projectId: run.projectId, runId: run.id, kind: "page", position }, tx));
    }
    // Whoever passed it on is done: their phone stops ringing, and is told later who has it.
    await tx.update(onCallDeliveries).set({ ringAt: sql`'infinity'::timestamptz` }).where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.userId, scope.userId), ne(onCallDeliveries.userId, userId), sql`${onCallDeliveries.ringAt} IS NOT NULL`));
    await tx.update(onCallDeliveries).set({ status: "cancelled" }).where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.userId, scope.userId), ne(onCallDeliveries.userId, userId), eq(onCallDeliveries.method, "push"), eq(onCallDeliveries.status, "pending")));
    const wait = run.steps[position % run.steps.length]!.waitMinutes;
    // Before the first step (held for maintenance) that step stays due, so the policy's own person is still paged.
    // So does the next one when someone just chose "Escalate now".
    const [escalated] = await tx.select({ id: sreIncidentTimelineEvents.id }).from(sreIncidentTimelineEvents)
      .where(and(eq(sreIncidentTimelineEvents.incidentId, incidentId), gte(sreIncidentTimelineEvents.createdAt, run.nextStepAt), sql`${sreIncidentTimelineEvents.eventData}->>'state' = 'escalated_now'`)).limit(1);
    if (run.position > 0 && !escalated) await tx.update(onCallRuns).set({ nextStepAt: sql`now() + make_interval(mins => ${wait})` }).where(eq(onCallRuns.id, run.id));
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
}

export async function stopOnCallTimer() {
  if (timer) clearInterval(timer);
  timer = undefined;
  stopping = true;
  await Promise.allSettled(unfinished);
}
