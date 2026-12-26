import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { onCallScheduleMembers, onCallSchedules } from "@/db/schema";
import { db } from "@/utils/db";

import { canRespond, listResponders, type Responder } from "./people";
import { projectsUsing } from "./schedule-use";
import { watchShifts } from "./shift-changes";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Who = { organizationId: string; userId: string };

/** A schedule that stops paging someone for `projects`. For those in `nobodyLeft`, nobody else in its rotation can be paged. */
export type LostSchedule = { id: string; name: string; projects: string[]; nobodyLeft: string[] };

/** Schedules of the organization with this person in the rotation, or as cover now or later. */
const schedulesOf = ({ organizationId, userId }: Who) => and(
  eq(onCallSchedules.organizationId, organizationId),
  sql`(EXISTS (SELECT 1 FROM on_call_schedule_members m WHERE m.schedule_id = ${onCallSchedules.id} AND m.user_id = ${userId}::uuid)
    OR EXISTS (SELECT 1 FROM on_call_overrides o WHERE o.schedule_id = ${onCallSchedules.id} AND o.user_id = ${userId}::uuid AND o.ends_at > now()))`,
);

/** What `before` was paged for and is not with `projectIds`. Per project, as pages are: a schedule can keep someone for one project and lose them for another. */
async function lostSchedules(who: Who, before: Responder | undefined, projectIds: Responder["projectIds"], executor: Pick<typeof db, "select" | "selectDistinct">): Promise<LostSchedule[]> {
  if (!before) return [];
  const schedules = await executor.select({ id: onCallSchedules.id, name: onCallSchedules.name }).from(onCallSchedules).where(schedulesOf(who)).orderBy(asc(onCallSchedules.name), asc(onCallSchedules.id));
  const lost = (await projectsUsing(who.organizationId, schedules.map(({ id }) => id), executor))
    .filter((project) => canRespond(before, project.id) && !canRespond({ ...before, projectIds }, project.id));
  if (!lost.length) return [];
  const rotation = await executor.select({ scheduleId: onCallScheduleMembers.scheduleId, userId: onCallScheduleMembers.userId }).from(onCallScheduleMembers)
    .where(inArray(onCallScheduleMembers.scheduleId, lost.map((project) => project.scheduleId)));
  const others = await listResponders(who.organizationId, [...new Set(rotation.map((row) => row.userId))].filter((id) => id !== who.userId), executor);
  return schedules.flatMap(({ id, name }) => {
    const projects = lost.filter((project) => project.scheduleId === id);
    if (!projects.length) return [];
    const team = others.filter((person) => rotation.some((row) => row.scheduleId === id && row.userId === person.id));
    return [{ id, name, projects: projects.map((project) => project.name), nobodyLeft: projects.filter((project) => !team.some((person) => canRespond(person, project.id))).map((project) => project.name) }];
  });
}

/** What someone would stop being paged for with this access: null is every project, an empty list none. */
export async function previewOffCall(who: Who, projectIds: Responder["projectIds"]): Promise<LostSchedule[]> {
  const [before] = await listResponders(who.organizationId, [who.userId]);
  return lostSchedules(who, before, projectIds, db);
}

/**
 * For a change to someone's access. Call it once their membership is locked and before the change; the function it returns
 * goes after it, tells them when they were on call, and says what they are no longer paged for.
 */
export async function watchAccess(tx: Tx, who: Who, actorUserId: string) {
  const now = new Date();
  // Two people losing access at once: the second change sees the first, so it knows when nobody is left.
  const schedules = await tx.select({ id: onCallSchedules.id, organizationId: onCallSchedules.organizationId }).from(onCallSchedules).where(schedulesOf(who)).orderBy(asc(onCallSchedules.id)).for("update");
  const [before] = await listResponders(who.organizationId, [who.userId], tx);
  const tellShifts: Array<Awaited<ReturnType<typeof watchShifts>>> = [];
  for (const schedule of schedules) tellShifts.push(await watchShifts(tx, schedule, actorUserId, now));

  return async (): Promise<LostSchedule[]> => {
    const [after] = await listResponders(who.organizationId, [who.userId], tx);
    const lost = await lostSchedules(who, before, after ? after.projectIds : [], tx);
    if (!lost.length) return lost;
    for (const tell of tellShifts) await tell(now);
    // The timer tells whoever takes over.
    await tx.update(onCallSchedules).set({ nextCheckAt: sql`now()` }).where(inArray(onCallSchedules.id, lost.map(({ id }) => id)));
    return lost;
  };
}
