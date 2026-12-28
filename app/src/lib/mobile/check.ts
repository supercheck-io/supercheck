import { and, eq, sql } from "drizzle-orm";

import { monitorResults, monitors } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveMonitor } from "@/lib/deletion/visibility";
import { loadReport } from "@/lib/mobile/report-failure";
import { screenshotUrl } from "@/lib/mobile/run";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

/** What a check stored about itself. */
export const checkColumns = {
  at: monitorResults.checkedAt,
  location: monitorResults.location,
  error: sql<string | null>`${monitorResults.details}->>'errorMessage'`,
  executionId: monitorResults.testExecutionId,
  reportUrl: monitorResults.testReportS3Url,
};

/** Why a failed check failed: the report's own error and screenshot for a browser check, else the stored error. */
export async function checkFailure(check: { error: string | null; executionId: string | null; reportUrl: string | null }) {
  const report = await loadReport(check.reportUrl);
  const failure = report?.failures[0];
  return {
    message: failure?.message ?? check.error,
    testTitle: failure?.title ?? null,
    screenshotUrl: screenshotUrl(check.executionId, failure?.screenshot),
    /** False too when the report was deleted, is too large or could not be read. */
    hasReport: report !== null,
  };
}

/** One check of one monitor of the project, or null. */
export async function getMobileCheck(context: AuthContext, monitorId: string, checkId: string) {
  const [check] = await db
    .select({
      ...checkColumns,
      id: monitorResults.id,
      isUp: monitorResults.isUp,
      responseTimeMs: monitorResults.responseTimeMs,
      inMaintenance: monitorResults.inMaintenance,
    })
    .from(monitorResults)
    .innerJoin(monitors, eq(monitors.id, monitorResults.monitorId))
    .where(and(
      eq(monitorResults.id, checkId),
      eq(monitorResults.monitorId, monitorId),
      eq(monitors.projectId, context.project.id),
      eq(monitors.organizationId, context.organizationId),
      liveMonitor(),
    ))
    .limit(1);
  if (!check) return null;
  // A report is only read for its error: it can be large.
  const { hasReport, ...failure } = check.isUp ? { hasReport: true } : await checkFailure(check);
  return {
    id: check.id,
    at: check.at,
    location: check.location,
    isUp: check.isUp,
    responseTimeMs: check.responseTimeMs,
    inMaintenance: check.inMaintenance === true,
    failure: "message" in failure ? failure : null,
    /** Page of the web app that shows the full report, also one the app could not read. It asks for a sign-in itself. */
    reportPath: check.reportUrl && isUuid(check.executionId) ? `/report/monitor/${monitorId}?report=${check.executionId}` : null,
    /** A failed browser check whose report was deleted or could not be read. */
    reportMissing: Boolean(check.reportUrl) && !hasReport,
  };
}
