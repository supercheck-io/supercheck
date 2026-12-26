import { and, asc, eq, gt, gte, inArray, isNotNull, lt, ne } from "drizzle-orm";

import { onCallDeliveries, onCallOverrides, onCallScheduleMembers, onCallSchedules, type EscalationStep, type onCallRuns } from "@/db/schema";
import { db } from "@/utils/db";

import { pageablePeople, type ProjectScope } from "./people";
import { onCallAt, pagingOrder, type Rotation } from "./rotation";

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

/** Who a schedule step of a run pages at `at`: whoever is on call or, for a `next` step, the first in turn whom this round of steps has not paged yet. */
export async function scheduleTarget(
  run: Pick<typeof onCallRuns.$inferSelect, "id" | "organizationId" | "projectId" | "steps">,
  step: EscalationStep,
  position: number,
  at: Date,
  executor: Pick<typeof db, "select"> = db,
): Promise<{ found: boolean; userId: string | null }> {
  const rotation = await loadRotation(run, step.targetId, at, executor);
  if (!rotation) return { found: false, userId: null };
  if (!step.next) return { found: true, userId: onCallAt(rotation, at)?.userId ?? null };
  const paged = await executor.select({ userId: onCallDeliveries.userId }).from(onCallDeliveries)
    .where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.kind, "page"), isNotNull(onCallDeliveries.userId), ne(onCallDeliveries.status, "nobody"),
      gte(onCallDeliveries.position, position - (position % run.steps.length)), lt(onCallDeliveries.position, position)));
  return { found: true, userId: pagingOrder(rotation, at).find((id) => !paged.some((row) => row.userId === id)) ?? null };
}

/** Whether the round before `position` had a step with no next person. Another round would page the same people again, so the project admins are next. */
export async function noNextPerson(run: Pick<typeof onCallRuns.$inferSelect, "id" | "steps">, position: number, executor: Pick<typeof db, "select"> = db): Promise<boolean> {
  const size = run.steps.length;
  const nextSteps = run.steps.flatMap((step, index) => (step.next ? [position - size + index] : []));
  if (position === 0 || position % size !== 0 || !nextSteps.length) return false;
  const [row] = await executor.select({ id: onCallDeliveries.id }).from(onCallDeliveries)
    .where(and(eq(onCallDeliveries.runId, run.id), eq(onCallDeliveries.kind, "page"), eq(onCallDeliveries.status, "nobody"), inArray(onCallDeliveries.position, nextSteps))).limit(1);
  return Boolean(row);
}
