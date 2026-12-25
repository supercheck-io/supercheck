/** On-call as the app shows it: one person, over all their projects. */
import { and, desc, eq, exists, gt, inArray, isNotNull, or, sql } from "drizzle-orm";

import { onCallDeliveries, onCallOverrides, onCallRuns, onCallScheduleMembers, onCallSchedules, organization, projects, sreIncidents } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { listSchedules, type ShiftView } from "@/lib/on-call/manage";
import { runStillNeeded } from "@/lib/on-call/still-needed";
import { checkPermissionWithContext, resolveProjectPermissionContext } from "@/lib/rbac/middleware";
import { db } from "@/utils/db";

type Person = { id: string; name: string };
/** `endsAt` is null while no end is in sight, for example when they are alone on the schedule. `then`: who takes over; null when nobody does. */
export type MyShift = { startsAt: Date; endsAt: Date | null; then: Person | null };

/** The person's own shifts, with shifts that follow each other at once joined. `shifts` is every shift for the next weeks, in order. */
export function myShifts(shifts: ShiftView[], userId: string, now = new Date()): MyShift[] {
  const mine: MyShift[] = [];
  for (let i = 0; i < shifts.length; i += 1) {
    if (shifts[i]!.person.id !== userId) continue;
    const { startsAt } = shifts[i]!;
    while (shifts[i + 1]?.person.id === userId && +shifts[i + 1]!.startsAt === +shifts[i]!.endsAt) i += 1;
    const { endsAt } = shifts[i]!;
    const after = shifts[i + 1];
    if (after) mine.push({ startsAt, endsAt, then: +after.startsAt === +endsAt ? after.person : null });
    // What follows the last shift is not known here.
    else if (startsAt <= now) mine.push({ startsAt, endsAt: null, then: null });
  }
  return mine;
}

export async function getMobileOnCall(userId: string, now = new Date()) {
  const [onSchedules, asked] = await Promise.all([
    db.selectDistinct({ projectId: onCallSchedules.projectId })
      .from(onCallSchedules)
      .innerJoin(organization, and(eq(organization.id, onCallSchedules.organizationId), isNotNull(organization.onCallEnabledAt), notInPendingOrganization(organization.id)))
      .where(or(
        exists(db.select({ one: sql`1` }).from(onCallScheduleMembers).where(and(eq(onCallScheduleMembers.scheduleId, onCallSchedules.id), eq(onCallScheduleMembers.userId, userId)))),
        exists(db.select({ one: sql`1` }).from(onCallOverrides).where(and(eq(onCallOverrides.scheduleId, onCallSchedules.id), eq(onCallOverrides.userId, userId), gt(onCallOverrides.endsAt, now)))),
      )),
    // Every incident they were paged for that nobody has acknowledged, also after the page moved on.
    db.selectDistinct({ id: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, createdAt: sreIncidents.createdAt, project: { id: projects.id, name: projects.name } })
      .from(onCallDeliveries)
      .innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId))
      .innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
      .innerJoin(projects, eq(projects.id, sreIncidents.projectId))
      .where(and(eq(onCallDeliveries.userId, userId), inArray(onCallDeliveries.status, ["pending", "sent"]), runStillNeeded(sql`${onCallRuns.id}`)))
      .orderBy(desc(sreIncidents.createdAt))
      .limit(50),
  ]);

  // Someone may have left a project they were on call for, so access is checked again for each.
  const projectIds = [...new Set([...onSchedules.map((row) => row.projectId), ...asked.map((row) => row.project.id)])];
  const contexts = new Map(
    (await Promise.all(projectIds.map((id) => resolveProjectPermissionContext(userId, id, { requireMembership: true }))))
      .flatMap((context) => (context && !context.orgPendingDeletion && checkPermissionWithContext("sre_incident", "view", context) ? [[context.project.id, context] as const] : [])),
  );
  const names = new Map((contexts.size ? await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, [...contexts.keys()])) : []).map((row) => [row.id, row.name]));

  const schedules = await Promise.all(onSchedules.map(async ({ projectId }) => {
    const context = contexts.get(projectId);
    if (!context) return [];
    const result = await listSchedules(context, true);
    if (!result.ok) return [];
    return result.schedules.map(({ id, name, timezone, onCallNow, next, shifts }) => ({
      id, name, timezone, onCallNow, next,
      project: { id: projectId, name: names.get(projectId) ?? "" },
      canCover: checkPermissionWithContext("sre_incident", "update", context),
      mine: myShifts(shifts ?? [], userId, now),
    }));
  }));
  return { waiting: asked.filter((row) => contexts.has(row.project.id)).map(({ createdAt: _createdAt, ...row }) => row), schedules: schedules.flat() };
}
