import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";

import { incidents, jobs, monitors, runs, sreIncidents, statusPages, user } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { monitorInMaintenanceSql } from "@/lib/maintenance/predicate";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { runCancelledSql } from "@/lib/run-status-filter";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { db } from "@/utils/db";

const LIST_LIMIT = 5;
const FAILED_JOB_DAYS = 14;

/** One state per monitor, so the four numbers on Home add up. Planned maintenance wins over up or down. */
export function monitorState(now: Date) {
  return sql<"paused" | "planned" | "down" | "up" | "pending">`CASE
    WHEN ${monitors.status} = 'paused' OR ${monitors.enabled} = false THEN 'paused'
    WHEN ${monitorInMaintenanceSql(sql`${monitors.id}`, now)} THEN 'planned'
    WHEN ${monitors.status} IN ('down', 'error') THEN 'down'
    WHEN ${monitors.status} = 'up' THEN 'up'
    ELSE 'pending' END`;
}

async function monitorSummary(context: AuthContext, now: Date) {
  const states = db
    .select({
      id: monitors.id,
      name: monitors.name,
      type: monitors.type,
      since: monitors.lastStatusChangeAt,
      state: monitorState(now).as("state"),
    })
    .from(monitors)
    .where(and(eq(monitors.projectId, context.project.id), eq(monitors.organizationId, context.organizationId), liveMonitor()))
    .as("states");
  const counts = { down: 0, up: 0, planned: 0, paused: 0, pending: 0 };
  const [tally, down] = await Promise.all([
    db.select({ state: states.state, total: sql<number>`count(*)`.mapWith(Number) }).from(states).groupBy(states.state),
    db
      .select({ id: states.id, name: states.name, type: states.type, since: states.since })
      .from(states)
      .where(eq(states.state, "down"))
      .orderBy(sql`${states.since} DESC NULLS LAST`)
      .limit(LIST_LIMIT),
  ]);
  for (const row of tally) counts[row.state] = row.total;
  return { counts, down };
}

const incidentColumns = {
  id: sreIncidents.id,
  number: sreIncidents.incidentNumber,
  title: sreIncidents.title,
  severity: sreIncidents.severity,
  status: sreIncidents.status,
  acknowledgedAt: sreIncidents.acknowledgedAt,
  assigneeUserId: sreIncidents.assigneeUserId,
  assigneeName: user.name,
  createdAt: sreIncidents.createdAt,
  resolvedAt: sreIncidents.resolvedAt,
};

async function incidentSummary(context: AuthContext) {
  const scope = and(eq(sreIncidents.projectId, context.project.id), eq(sreIncidents.organizationId, context.organizationId));
  const label = <T extends { status: typeof sreIncidents.$inferSelect.status; acknowledgedAt: Date | null }>(row: T) => ({
    ...row,
    displayStatus: getDisplayStatus(row.status, row.acknowledgedAt).value,
  });
  const [open, resolved] = await Promise.all([
    db
      .select(incidentColumns)
      .from(sreIncidents)
      .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
      .where(and(scope, ne(sreIncidents.status, "resolved")))
      // Most severe first ("sev1" sorts before "sev4"), then the one that has waited longest.
      .orderBy(sreIncidents.severity, sreIncidents.createdAt)
      .limit(LIST_LIMIT),
    db
      .select(incidentColumns)
      .from(sreIncidents)
      .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
      .where(and(scope, eq(sreIncidents.status, "resolved")))
      .orderBy(sql`${sreIncidents.resolvedAt} DESC NULLS LAST`)
      .limit(3),
  ]);
  return { open: open.map(label), resolved: resolved.map(label) };
}

/** Jobs whose latest finished run failed. A cancelled run says nothing about the job, so it is looked past. */
export async function failedJobs(context: AuthContext, now: Date, limit = LIST_LIMIT) {
  const latest = db
    .select({ id: runs.id, status: runs.status, completedAt: runs.completedAt, createdAt: runs.createdAt })
    .from(runs)
    .where(and(eq(runs.jobId, jobs.id), inArray(runs.status, ["passed", "failed", "error"]), sql`NOT ${runCancelledSql}`))
    .orderBy(desc(runs.createdAt))
    .limit(1)
    .as("latest");
  return db
    .select({ runId: latest.id, jobId: jobs.id, jobName: jobs.name, status: latest.status, at: sql<Date>`coalesce(${latest.completedAt}, ${latest.createdAt})`.mapWith(runs.completedAt) })
    .from(jobs)
    .innerJoinLateral(latest, sql`true`)
    .where(
      and(
        eq(jobs.projectId, context.project.id),
        eq(jobs.organizationId, context.organizationId),
        liveJob(),
        inArray(latest.status, ["failed", "error"]),
        sql`${latest.createdAt} > ${new Date(now.getTime() - FAILED_JOB_DAYS * 86_400_000).toISOString()}::timestamptz`,
      ),
    )
    .orderBy(desc(latest.createdAt))
    .limit(limit);
}

/** Published status pages, each with the public incident customers see now, if any. */
export async function statusPageSummary(context: AuthContext, limit = LIST_LIMIT) {
  const current = db
    .select({ id: incidents.id, name: incidents.name, status: incidents.status })
    .from(incidents)
    .where(and(eq(incidents.statusPageId, statusPages.id), sql`${incidents.status} NOT IN ('resolved', 'completed', 'scheduled')`))
    .orderBy(desc(incidents.createdAt))
    .limit(1)
    .as("current");
  const rows = await db
    .select({ id: statusPages.id, name: statusPages.name, incidentId: current.id, incidentName: current.name, incidentStatus: current.status })
    .from(statusPages)
    .leftJoinLateral(current, sql`true`)
    .where(and(eq(statusPages.projectId, context.project.id), eq(statusPages.organizationId, context.organizationId), eq(statusPages.status, "published")))
    .orderBy(statusPages.createdAt)
    .limit(limit);
  return rows.map(({ incidentId, incidentName, incidentStatus, ...page }) => ({
    ...page,
    incident: incidentId ? { id: incidentId, name: incidentName, status: incidentStatus } : null,
  }));
}

/** Everything the app's Home screen shows, in one request. A part the person may not view is null. */
export async function getMobileHome(context: AuthContext, now = new Date()) {
  const can = (resource: Parameters<typeof checkPermissionWithContext>[0]) => checkPermissionWithContext(resource, "view", context);
  const [monitorPart, incidentPart, jobPart, statusPagePart] = await Promise.all([
    can("monitor") ? monitorSummary(context, now) : null,
    can("sre_incident") ? incidentSummary(context) : null,
    can("job") ? failedJobs(context, now) : null,
    can("status_page") ? statusPageSummary(context) : null,
  ]);
  return { at: now.toISOString(), monitors: monitorPart, incidents: incidentPart, failedJobs: jobPart, statusPages: statusPagePart };
}
