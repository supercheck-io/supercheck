import { and, count, desc, eq, inArray, sql } from "drizzle-orm";

import { incidents, jobs, monitors, runs, statusPages } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveJob } from "@/lib/deletion/visibility";
import { monitorInMaintenanceSql } from "@/lib/maintenance/predicate";
import { runSaysNothingSql } from "@/lib/run-status-filter";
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

/** The latest finished run of a job. A cancelled or interrupted run says nothing about the job, so it is looked past. */
const latestRun = () =>
  db
    .select({ id: runs.id, status: runs.status, completedAt: runs.completedAt, createdAt: runs.createdAt })
    .from(runs)
    .where(and(eq(runs.jobId, jobs.id), inArray(runs.status, ["passed", "failed", "error"]), sql`NOT ${runSaysNothingSql()}`))
    .orderBy(desc(runs.createdAt))
    .limit(1)
    .as("latest");

/** Jobs whose latest finished run failed. */
export async function failedJobs(context: AuthContext, now: Date, limit = LIST_LIMIT) {
  const latest = latestRun();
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

/** How many jobs there are, and how many of them passed their latest finished run. */
export async function jobResults(context: AuthContext) {
  const latest = latestRun();
  const [row] = await db
    .select({ total: count(), passed: sql<number>`count(*) filter (where ${latest.status} = 'passed')`.mapWith(Number) })
    .from(jobs)
    .leftJoinLateral(latest, sql`true`)
    .where(and(eq(jobs.projectId, context.project.id), eq(jobs.organizationId, context.organizationId), liveJob()));
  return row!;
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
