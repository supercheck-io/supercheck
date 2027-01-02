import { and, asc, desc, eq, gt, sql } from "drizzle-orm";

import { onCallDeliveries, onCallOverrides, onCallScheduleMembers, onCallSchedules, onCallRuns, type EscalationStep } from "@/db/schema";
import { db } from "@/utils/db";

import { pageablePeople, type ProjectScope } from "./people";
import { onCallAt, ONE_PERSON_ROUNDS, pagingOrder, type Rotation } from "./rotation";

/** Longer than any shift, so cover that ended during the current one still says when it really began. */
const PAST_COVER_MS = 8 * 86_400_000;

/**
 * A schedule of the organization with its members, its cover around and after `from`, and who of them cannot be paged
 * for `projectId`; null when the schedule is gone. In a transaction the schedule is locked, so its times and its members are of one save.
 */
export async function loadRotation(
  scope: { organizationId: string; projectId: ProjectScope },
  scheduleId: string,
  from: Date,
  executor: Pick<typeof db, "select"> = db,
): Promise<Rotation | null> {
  const query = executor
    .select()
    .from(onCallSchedules)
    .where(and(eq(onCallSchedules.id, scheduleId), eq(onCallSchedules.organizationId, scope.organizationId)))
    .limit(1);
  const [schedule] = await (executor === db ? query : query.for("share"));
  if (!schedule) return null;
  const members = await executor
    .select({ userId: onCallScheduleMembers.userId })
    .from(onCallScheduleMembers)
    .where(eq(onCallScheduleMembers.scheduleId, scheduleId))
    .orderBy(asc(onCallScheduleMembers.position));
  const overrides = await executor
    .select({ id: onCallOverrides.id, userId: onCallOverrides.userId, startsAt: onCallOverrides.startsAt, endsAt: onCallOverrides.endsAt })
    .from(onCallOverrides)
    .where(and(eq(onCallOverrides.scheduleId, scheduleId), gt(onCallOverrides.endsAt, new Date(from.getTime() - PAST_COVER_MS))))
    .orderBy(asc(onCallOverrides.createdAt), asc(onCallOverrides.id));
  const memberIds = members.map((row) => row.userId);
  const everyone = [...new Set([...memberIds, ...overrides.map((cover) => cover.userId)])];
  const pageable = new Set((await pageablePeople(scope.organizationId, scope.projectId, everyone, executor)).map((person) => person.id));
  return {
    timezone: schedule.timezone,
    rotation: schedule.rotation,
    handoffTime: schedule.handoffTime.slice(0, 5),
    anchorDate: schedule.anchorDate,
    memberIds,
    overrides,
    unavailable: new Set(everyone.filter((id) => !pageable.has(id))),
  };
}

/** Who a schedule step pages at `at`: whoever is on call or, for a `next` step, the first in turn whom this round of steps has not paged yet. */
export async function scheduleTarget(
  scope: { organizationId: string; projectId: ProjectScope },
  step: EscalationStep,
  at: Date,
  paged: string[],
  executor: Pick<typeof db, "select"> = db,
): Promise<{ found: boolean; userId: string | null }> {
  const rotation = await loadRotation(scope, step.targetId, at, executor);
  if (!rotation) return { found: false, userId: null };
  if (!step.next) return { found: true, userId: onCallAt(rotation, at)?.userId ?? null };
  return { found: true, userId: pagingOrder(rotation, at).find((id) => !paged.includes(id)) ?? null };
}

type RoundRun = Pick<typeof onCallRuns.$inferSelect, "id" | "incidentId" | "steps" | "firstPosition">;

/** What became of the steps from `from` up to `position`. A check that keeps failing goes on in a new run, so the runs before it count back to the one that took step `from`. */
async function roundPages(run: RoundRun, from: number, position: number, executor: Pick<typeof db, "select">) {
  const step = sql<number>`${onCallDeliveries.position} - ${onCallRuns.firstPosition}`;
  const [first, end] = [from - run.firstPosition, position - run.firstPosition];
  const rows = await executor.select({ runId: onCallRuns.id, step: step.mapWith(Number), userId: onCallDeliveries.userId, scheduleId: onCallDeliveries.scheduleId, status: onCallDeliveries.status })
    .from(onCallDeliveries).innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId))
    .where(and(eq(onCallRuns.incidentId, run.incidentId), eq(onCallDeliveries.kind, "page"), sql`${onCallRuns.openedAt} <= (SELECT opened_at FROM on_call_runs WHERE id = ${run.id}::uuid)`, sql`${step} >= ${first} AND ${step} < ${end}`))
    .orderBy(desc(onCallRuns.openedAt));
  const start = rows.find((row) => row.step === first)?.runId ?? run.id;
  return rows.slice(0, rows.findLastIndex((row) => row.runId === start) + 1);
}

/** Everyone the round of steps that `position` belongs to has paged before it. */
export async function pagedThisRound(run: RoundRun, position: number, executor: Pick<typeof db, "select"> = db): Promise<string[]> {
  const pages = await roundPages(run, position - (position % run.steps.length), position, executor);
  return pages.flatMap((page) => (page.userId && page.status !== "nobody" ? [page.userId] : []));
}

/**
 * Whether the round before `position` had a step that found no next person, so another round would page the same people
 * again: "over". Or "new" when someone can be paged now who was not in it. Null when every such step paged someone.
 */
async function nextPersonMissing(run: RepeatingRun, position: number, at: Date, executor: Pick<typeof db, "select">): Promise<"over" | "new" | null> {
  const size = run.steps.length;
  if (!run.steps.some((step) => step.next)) return null;
  const pages = (await roundPages(run, position - size, position, executor)).filter((page) => page.status !== "nobody");
  const missing = run.steps.filter((step, index) => step.next && !pages.some((page) => page.step % size === index));
  const paged = pages.flatMap((page) => page.userId ?? []);
  for (const step of missing) if ((await scheduleTarget(run, step, at, paged, executor)).userId) return "new";
  return missing.length ? "over" : null;
}

type RepeatingRun = RoundRun & Pick<typeof onCallRuns.$inferSelect, "organizationId" | "projectId" | "repeatCount">;

/** The one person who can be paged at `at` by every schedule whose next person a step asks for; null when there are more, or nobody. */
export async function onlyPerson(run: Pick<RepeatingRun, "organizationId" | "projectId" | "steps">, at: Date, executor: Pick<typeof db, "select"> = db, rotationOf = (id: string) => loadRotation(run, id, at, executor)): Promise<string | null> {
  const people = new Set<string>();
  for (const scheduleId of new Set(run.steps.flatMap((step) => (step.next ? [step.targetId] : [])))) {
    const rotation = await rotationOf(scheduleId);
    for (const id of rotation ? pagingOrder(rotation, at) : []) people.add(id);
  }
  return people.size === 1 ? [...people][0]! : null;
}

/**
 * Whether a round beyond the repeats paged two people of the schedules that page a next person: the extra round for someone new.
 * shortcut: one person replaced between two steps of a round counts too, store the extra round on the run if that ever matters.
 */
async function extraRoundTaken(run: RepeatingRun, position: number, executor: Pick<typeof db, "select">): Promise<boolean> {
  const schedules = new Set(run.steps.flatMap((step) => (step.next ? [step.targetId] : [])));
  const rounds = new Map<number, Set<string>>();
  for (const page of await roundPages(run, run.firstPosition, position, executor)) {
    const round = Math.floor(page.step / run.steps.length);
    // Someone the page was passed to has no schedule here.
    if (round <= run.repeatCount || page.status === "nobody" || !page.userId || !page.scheduleId || !schedules.has(page.scheduleId)) continue;
    rounds.set(round, (rounds.get(round) ?? new Set()).add(page.userId));
  }
  return [...rounds.values()].some((people) => people.size > 1);
}

/** Whether paging ends before `position`: a round of steps is over and no other follows. Never more than one round after the last of `ONE_PERSON_ROUNDS`. */
export async function roundsOver(run: RepeatingRun, position: number, at: Date, executor: Pick<typeof db, "select"> = db): Promise<boolean> {
  const taken = position - run.firstPosition;
  if (taken <= 0 || taken % run.steps.length !== 0) return false;
  const rounds = taken / run.steps.length;
  if (rounds < ONE_PERSON_ROUNDS && (await onlyPerson(run, at, executor))) return false;
  const missing = await nextPersonMissing(run, position, at, executor);
  if (missing !== "new") return missing === "over" || rounds > run.repeatCount;
  // Whoever was added or came instead while one person was paged again gets their page before paging ends. Once, so that changes to the schedule cannot keep the admins waiting.
  return rounds > run.repeatCount && (rounds > ONE_PERSON_ROUNDS || (await extraRoundTaken(run, position, executor)));
}
