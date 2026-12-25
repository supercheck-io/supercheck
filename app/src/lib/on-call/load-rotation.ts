import { and, asc, eq, gt } from "drizzle-orm";

import { onCallOverrides, onCallScheduleMembers, onCallSchedules } from "@/db/schema";
import { db } from "@/utils/db";

import type { Rotation } from "./rotation";

/** A schedule of this project with its members and the cover that has not ended by `from`; null when it is gone. */
export async function loadRotation(
  scope: { organizationId: string; projectId: string },
  scheduleId: string,
  from: Date,
  executor: Pick<typeof db, "select"> = db,
): Promise<Rotation | null> {
  const [schedule] = await executor
    .select()
    .from(onCallSchedules)
    .where(and(eq(onCallSchedules.id, scheduleId), eq(onCallSchedules.organizationId, scope.organizationId), eq(onCallSchedules.projectId, scope.projectId)))
    .limit(1);
  if (!schedule) return null;
  const members = await executor
    .select({ userId: onCallScheduleMembers.userId })
    .from(onCallScheduleMembers)
    .where(eq(onCallScheduleMembers.scheduleId, scheduleId))
    .orderBy(asc(onCallScheduleMembers.position));
  const overrides = await executor
    .select({ userId: onCallOverrides.userId, startsAt: onCallOverrides.startsAt, endsAt: onCallOverrides.endsAt })
    .from(onCallOverrides)
    .where(and(eq(onCallOverrides.scheduleId, scheduleId), gt(onCallOverrides.endsAt, from)))
    .orderBy(asc(onCallOverrides.createdAt), asc(onCallOverrides.id));
  return {
    timezone: schedule.timezone,
    rotation: schedule.rotation,
    handoffTime: schedule.handoffTime.slice(0, 5),
    anchorDate: schedule.anchorDate,
    memberIds: members.map((row) => row.userId),
    overrides,
  };
}
