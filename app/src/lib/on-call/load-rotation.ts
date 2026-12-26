import { and, asc, eq, gt } from "drizzle-orm";

import { onCallOverrides, onCallScheduleMembers, onCallSchedules } from "@/db/schema";
import { db } from "@/utils/db";

import { pageablePeople } from "./people";
import type { Rotation } from "./rotation";

/** Longer than any shift, so cover that ended during the current one still says when it really began. */
const PAST_COVER_MS = 8 * 86_400_000;

/**
 * A schedule of the organization with its members, its cover around and after `from`, and who of them cannot be paged
 * for `projectId`, or for any project when that is null; null when the schedule is gone. In a transaction the schedule is locked, so its times and its members are of one save.
 */
export async function loadRotation(
  scope: { organizationId: string; projectId: string | null },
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
