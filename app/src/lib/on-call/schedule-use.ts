import { and, asc, eq, sql } from "drizzle-orm";

import { escalationPolicies, projects } from "@/db/schema";
import { db } from "@/utils/db";

/** One row for each project and schedule where a policy of the project has the schedule as a step. */
export async function projectsUsing(organizationId: string, scheduleIds: string[], executor: Pick<typeof db, "selectDistinct"> = db) {
  if (!scheduleIds.length) return [];
  const target = sql<string>`step->>'targetId'`;
  return executor
    .selectDistinct({ id: projects.id, name: projects.name, scheduleId: target })
    .from(escalationPolicies)
    .innerJoin(projects, and(eq(projects.id, escalationPolicies.projectId), sql`${projects.status} <> 'deleted'`))
    .innerJoin(sql`jsonb_array_elements(${escalationPolicies.steps}) AS step`, sql`step->>'targetType' = 'schedule'`)
    .where(and(eq(escalationPolicies.organizationId, organizationId), sql`${target} = ANY(${`{${scheduleIds.join(",")}}`}::text[])`))
    .orderBy(asc(projects.name), asc(projects.id));
}
