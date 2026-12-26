import { and, eq, inArray, or } from "drizzle-orm";

import { escalationPolicies, notificationPolicies, notificationProviders, onCallSchedules, sreServices, user } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { loadRotation } from "@/lib/on-call/load-rotation";
import { pageablePeople } from "@/lib/on-call/people";
import { shiftsBetween } from "@/lib/on-call/rotation";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { lapsedWriteBlock } from "@/lib/sre/lapsed-org-gate";
import { db } from "@/utils/db";

import type { OnCallNow } from "./types";

// shortcut: a project with more schedules shows the first ten, raise when someone has that many.
const MAX_TURNS = 10;
const LOOK_AHEAD_MS = 30 * 86_400_000;

/** Who gets paged in this project now: only the schedules its own policies use, with people who can work on its incidents. */
export async function onCallNow(context: AuthContext, now: Date): Promise<{ part: OnCallNow; nextAt: string | null }> {
  const scope = { organizationId: context.organizationId, projectId: context.project.id };
  const policies = await db.select({ steps: escalationPolicies.steps }).from(escalationPolicies)
    .where(and(
      eq(escalationPolicies.organizationId, scope.organizationId), eq(escalationPolicies.projectId, scope.projectId),
      // One that is only saved, and used by neither the project nor a service, pages nobody.
      or(
        inArray(escalationPolicies.id, db.select({ id: notificationPolicies.escalationPolicyId }).from(notificationPolicies).where(eq(notificationPolicies.projectId, scope.projectId))),
        inArray(escalationPolicies.id, db.select({ id: sreServices.escalationPolicyId }).from(sreServices).where(eq(sreServices.projectId, scope.projectId))),
      ),
    ));
  const targets = (type: string) => [...new Set(policies.flatMap((policy) => policy.steps.filter((step) => step.targetType === type).map((step) => step.targetId)))];
  const names = async (ids: string[]) => new Map(ids.length ? (await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))).map((row) => [row.id, row.name]) : []);

  if (!policies.length) {
    // An organization that cannot set on-call up is shown where its alerts go instead.
    if (await lapsedWriteBlock(scope.organizationId)) {
      const channels = checkPermissionWithContext("notification", "view", context)
        ? await db.select({ name: notificationProviders.name }).from(notificationProviders)
          .where(and(eq(notificationProviders.organizationId, scope.organizationId), eq(notificationProviders.projectId, scope.projectId), eq(notificationProviders.isEnabled, true)))
          .orderBy(notificationProviders.name).limit(MAX_TURNS)
        : [];
      return { part: { kind: "off", channels: channels.map((channel) => channel.name) }, nextAt: null };
    }
    return { part: { kind: "none", canSetUp: checkPermissionWithContext("sre_incident", "configure", context) }, nextAt: null };
  }

  const ids = targets("schedule");
  const schedules = ids.length
    ? await db.select({ id: onCallSchedules.id, name: onCallSchedules.name }).from(onCallSchedules)
      .where(and(eq(onCallSchedules.organizationId, scope.organizationId), inArray(onCallSchedules.id, ids))).orderBy(onCallSchedules.name).limit(MAX_TURNS)
    : [];
  if (!schedules.length) {
    const people = await pageablePeople(scope.organizationId, scope.projectId, targets("user"));
    return { part: { kind: "direct", names: people.map((person) => person.name) }, nextAt: null };
  }

  const turns = [];
  // One at a time: this page must not take the database connections that paging needs.
  for (const schedule of schedules) {
    const rotation = await loadRotation(scope, schedule.id, now);
    const shifts = rotation ? shiftsBetween(rotation, now, new Date(now.getTime() + LOOK_AHEAD_MS)) : [];
    const current = shifts[0] && shifts[0].startsAt <= now ? shifts[0] : null;
    let last = 0;
    // Turns of one person that follow each other are one turn to the reader.
    while (current && shifts[last + 1]?.userId === current.userId && +shifts[last + 1]!.startsAt === +shifts[last]!.endsAt) last += 1;
    const next = current ? shifts[last + 1] : shifts[0];
    turns.push({
      scheduleId: schedule.id, schedule: schedule.name, now: current?.userId ?? null, next: next?.userId ?? null,
      // No end in sight, for example when they are alone on the schedule.
      until: current ? (next ? shifts[last]!.endsAt.toISOString() : null) : (next?.startsAt.toISOString() ?? null),
    });
  }
  const people = await names([...new Set(turns.flatMap((turn) => [turn.now, turn.next].filter((id) => id !== null)))]);
  const person = (id: string | null) => (id ? { id, name: people.get(id) ?? "Unknown" } : null);
  return {
    part: { kind: "turns", turns: turns.map((turn) => ({ ...turn, now: person(turn.now), next: person(turn.next) })) },
    nextAt: turns.map((turn) => turn.until).filter((at) => at !== null).sort()[0] ?? null,
  };
}
