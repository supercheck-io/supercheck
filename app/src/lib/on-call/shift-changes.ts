import { and, eq, sql } from "drizzle-orm";

import { onCallDeliveries, onCallScheduleMembers, onCallSchedules } from "@/db/schema";
import { db } from "@/utils/db";

import { loadRotation } from "./load-rotation";
import { canRespond, listResponders, messagesTo } from "./people";
import { anchorFor, onCallAt, shiftsBetween, type Rotation } from "./rotation";
import { projectsUsing } from "./schedule-use";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const DAY_MS = 86_400_000;
/** Notices of one kind to one person in an hour: cover added and removed over and over must not flood anyone. */
const MAX_NOTICES = 3;

/**
 * Tells people about shifts someone else gave them or took from them. Call it before the change; the function it returns
 * goes after it, with the time that changed. The timer announces shifts that start within a day, except to someone who is on call already.
 */
export async function watchShifts(tx: Tx, schedule: { id: string; organizationId: string }, actorUserId: string, now: Date) {
  const usedBy = await projectsUsing(schedule.organizationId, [schedule.id], tx);
  // Whoever is really paged, as in the engine.
  const load = () => loadRotation({ organizationId: schedule.organizationId, projectId: usedBy.map((project) => project.id) }, schedule.id, now, tx);
  const before = usedBy.length ? await load() : null;

  /** Without `to`: until the shift that was running ends. */
  return async (from: Date, to: Date | undefined = before ? onCallAt(before, now)?.endsAt : undefined) => {
    const start = from > now ? from : now;
    const after = before && (await load());
    if (!before || !after || !to || to <= start) return;
    // For each person, the first moment in that time when `mine` has them on call and `other` does not, and the end of that shift.
    const only = (mine: Rotation, other: Rotation) => {
      const found = new Map<string, { startsAt: Date; endsAt: Date }>();
      for (const { userId, startsAt, endsAt } of shiftsBetween(mine, start, to)) {
        if (userId === actorUserId || found.has(userId)) continue;
        let same = startsAt > start ? startsAt : start;
        const end = endsAt < to ? endsAt : to;
        for (const shift of shiftsBetween(other, same, end)) {
          if (shift.userId !== userId || shift.startsAt > same) break;
          same = shift.endsAt;
        }
        if (same < end) found.set(userId, { startsAt: same, endsAt });
      }
      return found;
    };
    const tell = async (kind: "removed" | "upcoming", userId: string, shiftStartsAt: Date, shiftEndsAt: Date) => {
      const [person] = await listResponders(schedule.organizationId, [userId], tx);
      const reached = person && usedBy.find((p) => canRespond(person, p.id));
      // Losing access is one way to lose a shift, so they hear it all the same.
      const project = reached ?? (kind === "removed" ? usedBy[0] : undefined);
      if (!project) return;
      const recent = await tx.selectDistinct({ at: onCallDeliveries.createdAt }).from(onCallDeliveries)
        .where(and(eq(onCallDeliveries.scheduleId, schedule.id), eq(onCallDeliveries.userId, userId), eq(onCallDeliveries.kind, kind), sql`${onCallDeliveries.createdAt} > now() - interval '1 hour'`)).limit(MAX_NOTICES);
      if (recent.length >= MAX_NOTICES) return;
      const message = { organizationId: schedule.organizationId, projectId: project.id, kind, scheduleId: schedule.id, shiftStartsAt, shiftEndsAt };
      // A phone gets alerts only for projects its owner can open, so without access it is email alone.
      await tx.insert(onCallDeliveries).values(reached ? await messagesTo([userId], message, tx) : [{ ...message, userId, method: "email" }]);
    };
    for (const [userId, lost] of only(before, after)) await tell("removed", userId, lost.startsAt, to);
    for (const [userId, shift] of only(after, before)) if (shift.startsAt.getTime() > now.getTime() + DAY_MS || (shift.startsAt > now && onCallAt(before, now)?.userId === userId)) await tell("upcoming", userId, shift.startsAt, shift.endsAt);
  };
}

/** Takes someone out of every rotation before their account is deleted. The turns of the others stay as they are. */
export async function leaveSchedules(tx: Tx, userId: string) {
  const now = new Date();
  const schedules = await tx.select({ id: onCallSchedules.id, organizationId: onCallSchedules.organizationId }).from(onCallSchedules)
    // Those that name them as on call through cover too: deleting the account changes these rows as well, so lock them in order.
    .where(sql`${onCallSchedules.announcedUserId} = ${userId}::uuid OR ${onCallSchedules.id} IN (SELECT ${onCallScheduleMembers.scheduleId} FROM ${onCallScheduleMembers} WHERE ${onCallScheduleMembers.userId} = ${userId}::uuid)`)
    .orderBy(onCallSchedules.id).for("update");
  for (const { id, organizationId } of schedules) {
    const before = await loadRotation({ organizationId, projectId: null }, id, now, tx);
    const memberIds = before?.memberIds.filter((member) => member !== userId);
    await tx.delete(onCallScheduleMembers).where(and(eq(onCallScheduleMembers.scheduleId, id), eq(onCallScheduleMembers.userId, userId)));
    if (!memberIds?.length || !before?.memberIds.includes(userId)) continue;
    const anchorDate = anchorFor({ ...before, memberIds, handoffWeekday: new Date(`${before.anchorDate}T00:00:00Z`).getUTCDay() }, before, now);
    await tx.update(onCallSchedules).set({ anchorDate, nextCheckAt: sql`now()` }).where(eq(onCallSchedules.id, id));
  }
}
