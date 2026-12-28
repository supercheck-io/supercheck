import { and, eq, inArray, ne } from "drizzle-orm";

import { jobs, monitors, sreAlertEvents, sreIncidentAlerts, sreIncidents } from "@/db/schema";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { MAX_RUNBOOK_LINKS, safeRunbookUrl, type RunbookLink } from "@/lib/runbook-url";
import { db } from "@/utils/db";

const LOOKUP_MS = 3_000;

/**
 * The runbook link of each monitor and job whose alert is on the incident, one per address.
 * `view` leaves out the kinds the reader may not see. Never throws and gives up after a few seconds: a lookup must not stop or delay a page.
 */
export async function listIncidentRunbooks(
  scope: { organizationId: string; projectId: string },
  incidentId: string,
  view: { monitor: boolean; job: boolean } = { monitor: true, job: true },
): Promise<RunbookLink[]> {
  return (await listRunbooks(scope, [incidentId], view)).get(incidentId) ?? [];
}

/** The same for several incidents, by incident. */
export async function listRunbooks(scope: { organizationId: string; projectId: string }, incidentIds: string[], view = { monitor: true, job: true }): Promise<Map<string, RunbookLink[]>> {
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<Map<string, RunbookLink[]>>((resolve) => { timer = setTimeout(() => resolve(new Map()), LOOKUP_MS); });
  return Promise.race([readRunbooks(scope, incidentIds, view), tooSlow]).finally(() => clearTimeout(timer));
}

async function readRunbooks(scope: { organizationId: string; projectId: string }, incidentIds: string[], view: { monitor: boolean; job: boolean }): Promise<Map<string, RunbookLink[]>> {
  try {
    const rows = await db
      .select({
        incidentId: sreIncidentAlerts.incidentId,
        monitorName: monitors.name,
        monitorUrl: monitors.alertConfig,
        jobName: jobs.name,
        jobUrl: jobs.alertConfig,
      })
      .from(sreIncidentAlerts)
      .innerJoin(sreIncidents, and(eq(sreIncidents.id, sreIncidentAlerts.incidentId), eq(sreIncidents.organizationId, scope.organizationId), eq(sreIncidents.projectId, scope.projectId)))
      .innerJoin(sreAlertEvents, and(eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId), eq(sreAlertEvents.organizationId, scope.organizationId), eq(sreAlertEvents.projectId, scope.projectId)))
      .leftJoin(monitors, and(eq(sreAlertEvents.sourceType, "monitor"), eq(monitors.id, sreAlertEvents.sourceId), eq(monitors.organizationId, scope.organizationId), eq(monitors.projectId, scope.projectId), liveMonitor()))
      .leftJoin(jobs, and(eq(sreAlertEvents.sourceType, "job"), eq(jobs.id, sreAlertEvents.sourceId), eq(jobs.organizationId, scope.organizationId), eq(jobs.projectId, scope.projectId), liveJob()))
      .where(and(inArray(sreIncidentAlerts.incidentId, incidentIds), ne(sreIncidentAlerts.role, "red_herring")))
      .orderBy(sreIncidentAlerts.createdAt);
    const found = new Map<string, RunbookLink[]>();
    for (const row of rows) {
      const source = view.monitor && row.monitorName !== null
        ? { name: row.monitorName, url: safeRunbookUrl(row.monitorUrl?.runbookUrl) }
        : view.job && row.jobName !== null
          ? { name: row.jobName, url: safeRunbookUrl(row.jobUrl?.runbookUrl) }
          : null;
      const links = found.get(row.incidentId) ?? [];
      if (!source?.url || links.length >= MAX_RUNBOOK_LINKS || links.some((link) => link.url === source.url)) continue;
      found.set(row.incidentId, [...links, { name: source.name, url: source.url }]);
    }
    return found;
  } catch {
    return new Map();
  }
}
