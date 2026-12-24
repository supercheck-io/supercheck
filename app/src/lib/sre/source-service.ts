import { and, asc, eq, sql } from "drizzle-orm";

import { sreServiceResources, sreServices } from "@/db/schema";
import type { db } from "@/utils/db";

/**
 * The service an alert from this monitor or job belongs to. A check can be linked to several services: the one it
 * watches or that owns it comes before one that only depends on it, then the oldest link, so the pick never varies.
 */
export async function findServiceForSource(
  executor: Pick<typeof db, "select">,
  source: { organizationId: string; projectId: string; sourceType: "monitor" | "job"; sourceId: string },
): Promise<{ id: string } | undefined> {
  const [service] = await executor
    .select({ id: sreServices.id })
    .from(sreServiceResources)
    .innerJoin(sreServices, eq(sreServiceResources.serviceId, sreServices.id))
    .where(
      and(
        eq(sreServiceResources.resourceType, source.sourceType),
        eq(sreServiceResources.resourceId, source.sourceId),
        eq(sreServices.organizationId, source.organizationId),
        eq(sreServices.projectId, source.projectId),
        eq(sreServices.status, "active"),
      ),
    )
    .orderBy(
      sql`case ${sreServiceResources.relationship} when 'monitors' then 0 when 'owned' then 1 else 2 end`,
      asc(sreServiceResources.createdAt),
      asc(sreServiceResources.id),
    )
    .limit(1);
  return service;
}
