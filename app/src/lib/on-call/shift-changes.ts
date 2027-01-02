import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { member, onCallDeliveries, onCallScheduleMembers, onCallSchedules, organization, sreIncidents } from "@/db/schema";
import { db } from "@/utils/db";

import { loadRotation } from "./load-rotation";
import { canRespond, listResponders, messagesTo } from "./people";
import { hasOnCall } from "./plan";
import { anchorFor, onCallAt, shiftsBetween, type Rotation } from "./rotation";
import { projectsUsing } from "./schedule-use";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const DAY_MS = 86_400_000;
/** Notices of one kind to one person in an hour: cover added and removed over and over must not flood anyone. */
const MAX_NOTICES = 3;

/** One that was cancelled told them nothing, so it does not count. `accessLost`: only notices about lost access count, which have no end. */
export async function toldOften(tx: Tx, scheduleId: string, userId: string, kind: "removed" | "upcoming" | "shift", accessLost = false) {
  const recent = await tx.selectDistinct({ at: onCallDeliveries.createdAt }).from(onCallDeliveries)
    .where(and(eq(onCallDeliveries.scheduleId, scheduleId), eq(onCallDeliveries.userId, userId), eq(onCallDeliveries.kind, kind), inArray(onCallDeliveries.status, ["pending", "sent"]), accessLost ? isNull(onCallDeliveries.shiftEndsAt) : undefined, sql`${onCallDeliveries.createdAt} > now() - interval '1 hour'`)).limit(MAX_NOTICES);
  return recent.length >= MAX_NOTICES;
}

/**
 * First in every transaction that may write a notice: the notice needs the organization, which account deletion locks before
 * the schedules. With people who go on a schedule, a change to their access waits for this one, or this one for it.
 */
export async function lockOrganization(tx: Tx, organizationId: string, userIds: string[] = []) {
  await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, organizationId)).for("key share");
  if (userIds.length) await tx.select({ id: member.id }).from(member).where(and(eq(member.organizationId, organizationId), inArray(member.userId, userIds))).orderBy(asc(member.id)).for("share");
}

/**
 * Tells people about shifts someone else gave them or took from them. Call it before the change; the function it returns
 * goes after it, with the time that changed. The timer announces shifts that start within a day, except to someone who is on call already.
 */
export async function watchShifts(tx: Tx, schedule: { id: string; organizationId: string }, actorUserId: string, now: Date) {
  const usedBy = (await hasOnCall(schedule.organizationId, tx)) ? await projectsUsing(schedule.organizationId, [schedule.id], tx) : [];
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
      const project = person && usedBy.find((p) => canRespond(person, p.id));
      if (!project) return;
      if (await toldOften(tx, schedule.id, userId, kind)) return;
      await tx.insert(onCallDeliveries).values(await messagesTo([userId], { organizationId: schedule.organizationId, projectId: project.id, kind, scheduleId: schedule.id, shiftStartsAt, shiftEndsAt }, tx));
    };
    for (const [userId, lost] of only(before, after)) await tell("removed", userId, lost.startsAt, to);
    for (const [userId, shift] of only(after, before)) if (shift.startsAt.getTime() > now.getTime() + DAY_MS || (shift.startsAt > now && onCallAt(before, now)?.userId === userId)) await tell("upcoming", userId, shift.startsAt, shift.endsAt);
  };
}

/** Takes someone out of every rotation before their account is deleted. The turns of the others stay as they are. */
export async function leaveSchedules(tx: Tx, userId: string) {
  const now = new Date();
  // Deleting the account clears them from these. Before the schedules, the order in which the engine pages.
  await tx.select({ id: sreIncidents.id }).from(sreIncidents)
    .where(or(...[sreIncidents.createdByUserId, sreIncidents.assigneeUserId, sreIncidents.acknowledgedByUserId, sreIncidents.commanderUserId].map((column) => eq(column, userId))))
    .orderBy(asc(sreIncidents.id)).for("no key update");
  const schedules = await tx.select({ id: onCallSchedules.id, organizationId: onCallSchedules.organizationId }).from(onCallSchedules)
    // Those that name them as on call through cover too: deleting the account changes these rows as well, so lock them in order.
    .where(sql`${onCallSchedules.announcedUserId} = ${userId}::uuid OR ${onCallSchedules.id} IN (SELECT ${onCallScheduleMembers.scheduleId} FROM ${onCallScheduleMembers} WHERE ${onCallScheduleMembers.userId} = ${userId}::uuid)`)
    .orderBy(onCallSchedules.id).for("update");
  for (const { id, organizationId } of schedules) {
    const before = await loadRotation({ organizationId, projectId: null }, id, now, tx);
    const memberIds = before?.memberIds.filter((member) => member !== userId);
    await tx.delete(onCallScheduleMembers).where(and(eq(onCallScheduleMembers.scheduleId, id), eq(onCallScheduleMembers.userId, userId)));
    // Their cover goes with the account, so whoever it covered is on call at once.
    await tx.update(onCallSchedules).set({ nextCheckAt: sql`now()` }).where(eq(onCallSchedules.id, id));
    if (!memberIds?.length || !before?.memberIds.includes(userId)) continue;
    const anchorDate = anchorFor({ ...before, memberIds, handoffWeekday: new Date(`${before.anchorDate}T00:00:00Z`).getUTCDay() }, before, now);
    await tx.update(onCallSchedules).set({ anchorDate }).where(eq(onCallSchedules.id, id));
  }
}
