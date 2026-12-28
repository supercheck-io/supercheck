import { and, eq, sql } from "drizzle-orm";

import { sreIncidents, user } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { readCommandCenter } from "@/lib/command-center/load";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { db } from "@/utils/db";

const LIST_LIMIT = 5;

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

const label = <T extends { status: typeof sreIncidents.$inferSelect.status; acknowledgedAt: Date | null }>(row: T) => ({
  ...row,
  displayStatus: getDisplayStatus(row.status, row.acknowledgedAt).value,
});

async function resolvedIncidents(context: AuthContext) {
  const resolved = await db
    .select(incidentColumns)
    .from(sreIncidents)
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    .where(and(eq(sreIncidents.projectId, context.project.id), eq(sreIncidents.organizationId, context.organizationId), eq(sreIncidents.status, "resolved")))
    .orderBy(sql`${sreIncidents.resolvedAt} DESC NULLS LAST`)
    .limit(3);
  return resolved.map(label);
}

/**
 * Everything the app's Home screen shows, in one request. A part the person may not view is null. `line` is the
 * web home page's own sentence. The other fields are also what installed apps make their sentence from.
 */
export async function getMobileHome(context: AuthContext, now = new Date()) {
  const [{ center, works, monitors, incidents, jobs, statusPages }, resolved] = await Promise.all([
    readCommandCenter(context, now, { fixed: false }),
    checkPermissionWithContext("sre_incident", "view", context) ? resolvedIncidents(context) : null,
  ]);
  // Installed apps make their sentence from these two: missing ones would read as "no access" and could show green.
  if (monitors === "failed" || incidents === "failed") throw new Error("Home could not be read");
  return {
    at: center.at,
    line: center.line,
    /** Everything is up and fresh: only then may a status page be called behind. */
    works,
    monitors: monitors && {
      counts: monitors.data.counts,
      down: monitors.data.rows
        .filter((row) => row.state === "down")
        .sort((a, b) => (b.since?.getTime() ?? 0) - (a.since?.getTime() ?? 0))
        .slice(0, LIST_LIMIT)
        .map(({ id, name, type, since }) => ({ id, name, type, since })),
    },
    // The banner's own rows in its order. `openingAt`: what Acknowledge answers.
    incidents: incidents && resolved && {
      open: incidents.data.rows.slice(0, LIST_LIMIT).map((row) => label({
        id: row.id, number: row.number, title: row.title, severity: row.severity, status: row.status, acknowledgedAt: row.acknowledgedAt,
        assigneeUserId: row.assigneeId, assigneeName: row.assigneeName, createdAt: row.createdAt, resolvedAt: row.resolvedAt, openingAt: row.reopenedAt ?? row.createdAt,
      })),
      resolved,
    },
    failedJobs: jobs && jobs !== "failed" ? jobs.data.slice(0, LIST_LIMIT) : null,
    statusPages: statusPages && statusPages !== "failed" ? statusPages.data.slice(0, LIST_LIMIT) : null,
  };
}
