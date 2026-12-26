import { and, eq, ne, sql } from "drizzle-orm";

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

/**
 * Everything the app's Home screen shows, in one request. A part the person may not view is null. `line` is the
 * web home page's own sentence. The other fields are also what installed apps make their sentence from.
 */
export async function getMobileHome(context: AuthContext, now = new Date()) {
  const [{ center, monitors, jobs, statusPages }, incidents] = await Promise.all([
    readCommandCenter(context, now, { fixed: false }),
    checkPermissionWithContext("sre_incident", "view", context) ? incidentSummary(context) : null,
  ]);
  // Installed apps make their sentence from the monitors: missing ones would read as "no access" and could show green.
  if (monitors === "failed") throw new Error("Home could not be read");
  return {
    at: center.at,
    line: center.line,
    monitors: monitors && {
      counts: monitors.data.counts,
      down: monitors.data.rows
        .filter((row) => row.state === "down")
        .sort((a, b) => (b.since?.getTime() ?? 0) - (a.since?.getTime() ?? 0))
        .slice(0, LIST_LIMIT)
        .map(({ id, name, type, since }) => ({ id, name, type, since })),
    },
    incidents,
    failedJobs: jobs && jobs !== "failed" ? jobs.data.slice(0, LIST_LIMIT) : null,
    statusPages: statusPages && statusPages !== "failed" ? statusPages.data.slice(0, LIST_LIMIT) : null,
  };
}
