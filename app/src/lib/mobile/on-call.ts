/** On-call as the app shows it: one person, over all their projects. */
import { and, desc, eq, exists, gt, inArray, ne, or, sql } from "drizzle-orm";

import { onCallDeliveries, onCallOverrides, onCallRuns, onCallScheduleMembers, onCallSchedules, organization, projects, sreIncidents } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { listSchedules, type ShiftView } from "@/lib/on-call/manage";
import { organizationHasOnCall } from "@/lib/on-call/plan";
import { projectsUsing } from "@/lib/on-call/schedule-use";
import { messageNeeded } from "@/lib/on-call/still-needed";
import { checkPermissionWithContext, resolveProjectPermissionContext } from "@/lib/rbac/middleware";
import { db } from "@/utils/db";

type Person = { id: string; name: string };
/** `endsAt` is null while no end is in sight, for example when they are alone on the schedule. `then`: who takes over; null when nobody does. */
export type MyShift = { startsAt: Date; endsAt: Date | null; then: Person | null };

/** The person's own shifts, with shifts that follow each other at once joined. `shifts` is every shift for the next weeks, in order, and `following` the one after them. */
export function myShifts(shifts: ShiftView[], userId: string, following: ShiftView | null = null): MyShift[] {
  const mine: MyShift[] = [];
  for (let i = 0; i < shifts.length; i += 1) {
    if (shifts[i]!.person.id !== userId) continue;
    const { startsAt } = shifts[i]!;
    while (shifts[i + 1]?.person.id === userId && +shifts[i + 1]!.startsAt === +shifts[i]!.endsAt) i += 1;
    const { endsAt } = shifts[i]!;
    const after = shifts[i + 1] ?? following;
    const then = after && +after.startsAt === +endsAt ? after.person : null;
    // Still theirs after the last shift that was read: the end is further away than that.
    mine.push(then?.id === userId ? { startsAt, endsAt: null, then: null } : { startsAt, endsAt, then });
  }
  return mine;
}

/** Every incident they were paged for that nobody has acknowledged, also after the page moved on. `asked`: they acknowledged it and are asked "Still working on this?". */
function pagedIncidents(userId: string) {
  return db.select({ id: sreIncidents.id, runId: onCallRuns.id, asked: sql<boolean>`${onCallDeliveries.kind} = 'test'`, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, createdAt: sreIncidents.createdAt, project: { id: projects.id, name: projects.name }, sent: sql<boolean>`bool_or(${onCallDeliveries.status} = 'sent')` })
    .from(onCallDeliveries)
    .innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId))
    .innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .innerJoin(projects, eq(projects.id, sreIncidents.projectId))
    .where(and(eq(onCallDeliveries.userId, userId), inArray(onCallDeliveries.status, ["pending", "sent"]), messageNeeded(onCallDeliveries.kind, sql`${onCallRuns.id}`),
      // Only who has it now: someone before them may have been asked about it too.
      or(ne(onCallDeliveries.kind, "test"), eq(onCallDeliveries.userId, sreIncidents.acknowledgedByUserId))))
    .groupBy(sreIncidents.id, onCallRuns.id, projects.id, sql`${onCallDeliveries.kind} = 'test'`)
    .orderBy(desc(sreIncidents.createdAt))
    .limit(50);
}

/** Someone may have left a project they were on call for, so access is checked again for each. */
async function incidentContexts(userId: string, projectIds: string[]) {
  return new Map(
    (await Promise.all(projectIds.map((id) => resolveProjectPermissionContext(userId, id, { requireMembership: true }))))
      .flatMap((context) => (context && !context.orgPendingDeletion && checkPermissionWithContext("sre_incident", "view", context) ? [[context.project.id, context] as const] : [])),
  );
}

/** Unacknowledged incidents that wait for this person, over all their projects, newest first. `sent`: a page has left, so they were paged. */
export async function getWaitingIncidents(userId: string) {
  const asked = (await pagedIncidents(userId)).filter((row) => !row.asked);
  const contexts = await incidentContexts(userId, [...new Set(asked.map((row) => row.project.id))]);
  return waiting(asked, contexts);
}

const waiting = (asked: Awaited<ReturnType<typeof pagedIncidents>>, contexts: Map<string, unknown>) =>
  asked.filter((row) => contexts.has(row.project.id)).map(({ createdAt: _createdAt, ...row }) => row);

export async function getMobileOnCall(userId: string, now = new Date()) {
  const [onSchedules, asked] = await Promise.all([
    db.select({ id: onCallSchedules.id, organizationId: onCallSchedules.organizationId })
      .from(onCallSchedules)
      .innerJoin(organization, and(eq(organization.id, onCallSchedules.organizationId), notInPendingOrganization(organization.id)))
      // Nobody is on call while the plan does not include it.
      .where(and(organizationHasOnCall(onCallSchedules.organizationId), or(
        exists(db.select({ one: sql`1` }).from(onCallScheduleMembers).where(and(eq(onCallScheduleMembers.scheduleId, onCallSchedules.id), eq(onCallScheduleMembers.userId, userId)))),
        exists(db.select({ one: sql`1` }).from(onCallOverrides).where(and(eq(onCallOverrides.scheduleId, onCallSchedules.id), eq(onCallOverrides.userId, userId), gt(onCallOverrides.endsAt, now)))),
      ))),
    pagedIncidents(userId),
  ]);

  // A schedule pages nobody until a policy of some project uses it.
  const organizationIds = [...new Set(onSchedules.map((row) => row.organizationId))];
  const uses = await Promise.all(organizationIds.map((id) => projectsUsing(id, onSchedules.filter((row) => row.organizationId === id).map((row) => row.id))));

  const projectIds = [...new Set([...uses.flat().map((row) => row.id), ...asked.map((row) => row.project.id)])];
  const contexts = await incidentContexts(userId, projectIds);

  const schedules = await Promise.all(uses.map(async (rows) => {
    const mine = [...new Set(rows.map((row) => row.id))].flatMap((id) => contexts.get(id) ?? []);
    const result = mine[0] && (await listSchedules(mine[0], { days: 30, after: true }));
    if (!result?.ok) return [];
    return result.schedules.flatMap(({ id, name, timezone, onCallNow, next, members, covers, shifts, afterShifts, usedBy }) => {
      // The phone opens a schedule through one project: one where they can also change cover, when there is one.
      const through = mine.filter((context) => usedBy.some((project) => project.id === context.project.id));
      const context = through.find((c) => checkPermissionWithContext("sre_incident", "update", c)) ?? through[0];
      if (!context) return [];
      const paged = usedBy.some((project) => !project.skipped.some((person) => person.id === userId));
      return [{
        id, name, timezone, onCallNow, next,
        // For the colours, which depend on everyone on the schedule.
        members, covers: covers.map(({ person }) => ({ person })),
        project: { id: context.project.id, name: usedBy.find((project) => project.id === context.project.id)!.name },
        canCover: checkPermissionWithContext("sre_incident", "update", context),
        mine: paged ? myShifts(shifts ?? [], userId, afterShifts) : [],
      }];
    });
  }));
  return { waiting: waiting(asked, contexts).map(({ sent: _sent, ...row }) => row), schedules: schedules.flat() };
}
