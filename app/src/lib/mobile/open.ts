import { and, eq, inArray } from "drizzle-orm";

import { monitors, runs, sreIncidents } from "@/db/schema";
import { liveMonitor, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

/** The kinds of link, with what a person must be allowed to view for each. */
export const LINK_KINDS = { incident: "sre_incident", run: "job", monitor: "monitor" } as const;
export type LinkKind = keyof typeof LINK_KINDS;

/** The project a link belongs to, looked for only in the projects this person can open. A link itself names none. */
export async function projectOfLink(projectIds: string[], kind: LinkKind, id: string): Promise<string | null> {
  if (!projectIds.length) return null;
  const table = { incident: sreIncidents, run: runs, monitor: monitors }[kind];
  const [found] = await db
    .select({ projectId: table.projectId })
    .from(table)
    .where(and(eq(table.id, id), inArray(table.projectId, projectIds), kind === "monitor" ? liveMonitor() : kind === "run" ? liveRunOfLiveJob(runs.jobId) : undefined))
    .limit(1);
  return found?.projectId ?? null;
}
