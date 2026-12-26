import { eq, sql } from "drizzle-orm";

import { notificationProviders, onCallSchedules, user, type EscalationStep } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import type { SreSeverity } from "@/lib/sre/alert-severity";
import { db } from "@/utils/db";

import { resolveTarget } from "./engine";
import { pageableChannel } from "./page-send";
import { policyInUseAt, policyJoins, severityPages } from "./still-needed";

type PolicyRef = { id: string; name: string };
/** `target` is the schedule, person or channel paged first. */
export type WhoIsPaged =
  | { paged: true; policy: PolicyRef; target: string }
  | { paged: false; reason: "no_policy" }
  | { paged: false; reason: "severity_not_paged" | "nobody_reachable"; policy: PolicyRef };

async function targetName({ targetType, targetId }: EscalationStep) {
  const [row] = targetType === "schedule" ? await db.select({ name: onCallSchedules.name }).from(onCallSchedules).where(eq(onCallSchedules.id, targetId))
    : targetType === "user" ? await db.select({ name: user.name }).from(user).where(eq(user.id, targetId))
    : await db.select({ name: notificationProviders.name }).from(notificationProviders).where(eq(notificationProviders.id, targetId));
  return row?.name;
}

/**
 * Who an incident of this severity that opens now would page first, and if nobody, why. The rule is the SQL that opens
 * real pages, and steps that reach nobody are passed over like there. Checks no permission: the caller must have proved
 * the scope. Maintenance and paused checks belong to one incident and only delay its page, so they are not looked at.
 */
export async function whoIsPaged(scope: { organizationId: string; projectId: string }, severity: SreSeverity, serviceId?: string | null): Promise<WhoIsPaged> {
  const [row] = await db.execute<{ id: string; name: string; steps: EscalationStep[]; pages: boolean }>(sql`
    SELECT ep.id, ep.name, ep.steps, ${severityPages(sql`${severity}::text`)} AS pages
    FROM projects p JOIN organization o ON o.id = p.organization_id
    ${policyJoins(sql`p.id`, sql`${serviceId ?? null}::uuid`)}
    WHERE p.id = ${scope.projectId}::uuid AND p.organization_id = ${scope.organizationId}::uuid AND p.status <> 'deleted'
      AND ${notInPendingOrganization(sql`o.id`)} AND ${policyInUseAt(sql`now()`)}`);
  if (!row) return { paged: false, reason: "no_policy" };
  const policy = { id: row.id, name: row.name };
  if (!row.pages) return { paged: false, reason: "severity_not_paged", policy };
  const now = new Date();
  for (const step of row.steps) {
    const reachable = step.targetType === "channel"
      ? await pageableChannel(scope.organizationId, scope.projectId, step.targetId)
      : (await resolveTarget(db, scope, step, now)).reachable;
    const target = reachable && (await targetName(step));
    if (target) return { paged: true, policy, target };
  }
  return { paged: false, reason: "nobody_reachable", policy };
}
