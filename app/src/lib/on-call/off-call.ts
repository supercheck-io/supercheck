import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import { member, onCallDeliveries, onCallSchedules, sreIncidents } from "@/db/schema";
import { db } from "@/utils/db";

import { loadRotation } from "./load-rotation";
import { canRespond, listResponders, messagesTo, type ProjectScope, type Responder } from "./people";
import { hasOnCall } from "./plan";
import { onCallAt, shiftsBetween, type Rotation } from "./rotation";
import { projectsUsing } from "./schedule-use";
import { lockOrganization, toldOften } from "./shift-changes";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Who = { organizationId: string; userId: string };

/**
 * A schedule that stops paging someone for `projects`. Nobody else in its rotation can be paged for those in `nobodyLeft`;
 * until `coveredUntil` someone who covers is.
 */
export type LostSchedule = { id: string; name: string; projects: string[]; nobodyLeft: Array<{ project: string; coveredUntil: Date | null }> };

const FOREVER = new Date(8.64e15);

/** Schedules of the organization with this person in the rotation, or as cover now or later. */
const schedulesOf = ({ organizationId, userId }: Who) => and(
  eq(onCallSchedules.organizationId, organizationId),
  sql`(EXISTS (SELECT 1 FROM on_call_schedule_members m WHERE m.schedule_id = ${onCallSchedules.id} AND m.user_id = ${userId}::uuid)
    OR EXISTS (SELECT 1 FROM on_call_overrides o WHERE o.schedule_id = ${onCallSchedules.id} AND o.user_id = ${userId}::uuid AND o.ends_at > now()))`,
);

/** When the cover that runs now ends, for a rotation with nobody left in it. */
function coveredUntil(rotation: Rotation, now: Date): Date | null {
  let end = now;
  for (const shift of shiftsBetween(rotation, now, FOREVER)) {
    if (shift.startsAt > end) break;
    end = shift.endsAt;
  }
  return end > now ? end : null;
}

/** The schedules that page `before` for a project and would not with `projectIds`. Per project, as pages are: a schedule can keep someone for one project and lose them for another. */
async function affectedSchedules(who: Who, before: Responder | undefined, projectIds: Responder["projectIds"], now: Date, executor: Pick<typeof db, "select" | "selectDistinct" | "execute">) {
  // Without on-call in the plan no schedule pages anyone.
  if (!before || !(await hasOnCall(who.organizationId, executor))) return [];
  const after = { ...before, projectIds };
  const schedules = await executor.select({ id: onCallSchedules.id, name: onCallSchedules.name }).from(onCallSchedules).where(schedulesOf(who)).orderBy(asc(onCallSchedules.name), asc(onCallSchedules.id));
  const uses = await projectsUsing(who.organizationId, schedules.map(({ id }) => id), executor);
  const affected = [];
  for (const { id, name } of schedules) {
    const usedBy = uses.filter((use) => use.scheduleId === id);
    const lost = usedBy.filter((use) => canRespond(before, use.id) && !canRespond(after, use.id));
    const rotation = lost.length ? await loadRotation({ organizationId: who.organizationId, projectId: null }, id, now, executor) : null;
    if (!rotation) continue;
    const everyone = [...new Set([...rotation.memberIds, ...rotation.overrides.map((cover) => cover.userId)])];
    const others = await listResponders(who.organizationId, everyone.filter((userId) => userId !== who.userId), executor);
    /** The rotation as it pages for this scope, with the person's access before or after. */
    const pagedFor = (scope: ProjectScope, person: Responder) => {
      const pageable = new Set([...others, person].filter((one) => canRespond(one, scope)).map((one) => one.id));
      return { ...rotation, unavailable: new Set(everyone.filter((userId) => !pageable.has(userId))) };
    };
    const nobodyLeft = lost.flatMap((use) => {
      const left = pagedFor(use.id, after);
      return left.memberIds.some((userId) => !left.unavailable.has(userId)) ? [] : [{ project: use.name, coveredUntil: coveredUntil(left, now) }];
    });
    const view: LostSchedule = { id, name, projects: lost.map((use) => use.name), nobodyLeft };
    affected.push({
      view, lost,
      gone: !usedBy.some((use) => canRespond(after, use.id)),
      onCallBefore: (scope: ProjectScope) => onCallAt(pagedFor(scope, before), now),
      onCallAfter: (scope: ProjectScope) => onCallAt(pagedFor(scope, after), now),
      usedBy: usedBy.map((use) => use.id),
    });
  }
  return affected;
}

/** What someone would stop being paged for with this access: null is every project, an empty list none. */
export async function previewOffCall(who: Who, projectIds: Responder["projectIds"]): Promise<LostSchedule[]> {
  const [before] = await listResponders(who.organizationId, [who.userId]);
  return (await affectedSchedules(who, before, projectIds, new Date(), db)).map(({ view }) => view);
}

/**
 * For a change to someone's access. Call it first in the transaction; the function it returns goes after the change, tells
 * whoever is on call or no longer is because of it, except someone who changed their own access, and says what the person is no longer paged for.
 */
export async function watchAccess(tx: Tx, who: Who, actorUserId: string) {
  // One order everywhere: organization, membership, incidents, schedules. Account deletion and the engine take them so too.
  await lockOrganization(tx, who.organizationId);
  // With the one who makes the change, whose own role is read again after this: two admins who change each other then wait here.
  await tx.select({ id: member.id }).from(member).where(and(inArray(member.userId, [who.userId, actorUserId]), eq(member.organizationId, who.organizationId))).orderBy(asc(member.id)).for("update");
  // Those the change takes from them.
  await tx.select({ id: sreIncidents.id }).from(sreIncidents)
    .where(and(eq(sreIncidents.organizationId, who.organizationId), or(eq(sreIncidents.assigneeUserId, who.userId), eq(sreIncidents.commanderUserId, who.userId)), ne(sreIncidents.status, "resolved")))
    .orderBy(asc(sreIncidents.id)).for("no key update");
  // Two people losing access at once: the second change sees the first, so it knows when nobody is left.
  await tx.select({ id: onCallSchedules.id }).from(onCallSchedules).where(schedulesOf(who)).orderBy(asc(onCallSchedules.id)).for("update");
  const [before] = await listResponders(who.organizationId, [who.userId], tx);

  return async (): Promise<LostSchedule[]> => {
    const now = new Date();
    const [after] = await listResponders(who.organizationId, [who.userId], tx);
    const affected = await affectedSchedules(who, before, after ? after.projectIds : [], now, tx);
    for (const { view, lost, gone, usedBy, onCallBefore, onCallAfter } of affected) {
      const notice = { organizationId: who.organizationId, scheduleId: view.id, shiftStartsAt: now };
      const wasOnCall = lost.filter((use) => onCallBefore(use.id)?.userId === who.userId);
      if (gone) {
        // What was still to be said about their shifts is not true any more.
        await tx.update(onCallDeliveries).set({ status: "cancelled" })
          .where(and(eq(onCallDeliveries.scheduleId, view.id), eq(onCallDeliveries.userId, who.userId), eq(onCallDeliveries.status, "pending"), isNull(onCallDeliveries.runId)));
        // A phone gets alerts only for projects its owner can open, so this is email alone.
        if (wasOnCall.length && who.userId !== actorUserId && !(await toldOften(tx, view.id, who.userId, "removed", true))) {
          await tx.insert(onCallDeliveries).values({ ...notice, userId: who.userId, projectId: wasOnCall[0]!.id, kind: "removed", method: "email" });
        }
      }
      // The timer tells whoever has the shift over all projects. Someone who takes over only some of them hears it here, once.
      const told = new Set([onCallAfter(usedBy)?.userId]);
      for (const use of wasOnCall) {
        const next = onCallAfter(use.id);
        if (!next || told.has(next.userId)) continue;
        told.add(next.userId);
        if (await toldOften(tx, view.id, next.userId, "shift")) continue;
        await tx.insert(onCallDeliveries).values(await messagesTo([next.userId], { ...notice, projectId: use.id, kind: "shift", shiftEndsAt: next.endsAt }, tx));
      }
    }
    // Access they get back changes who is on call too, and `affected` holds only what they lost.
    await tx.update(onCallSchedules).set({ nextCheckAt: sql`now()` }).where(schedulesOf(who));
    return affected.map(({ view }) => view);
  };
}
