import { eq, sql } from "drizzle-orm";
import type { db } from "@/utils/db";
import { jobs } from "@/db/schema";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import type { JobStatus } from "@/db/schema";

/**
 * Recompute a job's stored status from its runs in one statement: running while any run is queued
 * or running, otherwise the newest finished run with a result. A blocked run never ran, and a cancelled
 * or interrupted one says nothing, so they do not change the status; a job left running with only such
 * runs goes back to pending, as does a job with no runs. Matches the worker's syncJobStatusFromRuns. Call after the triggering
 * run row is written or deleted.
 */
export async function syncJobStatusFromRuns(
  tx: Pick<typeof db, "update">,
  jobId: string,
): Promise<void> {
  await tx
    .update(jobs)
    .set({
      status: sql<JobStatus>`CASE
        WHEN EXISTS (SELECT 1 FROM runs WHERE job_id = ${jobId} AND status IN ('queued', 'running')) THEN 'running'
        ELSE COALESCE(
          (SELECT status
             FROM runs
            WHERE job_id = ${jobId} AND status IN ('passed', 'failed', 'error') AND NOT ${runSaysNothingSql(sql`error_details`)}
            ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 1),
          CASE
            WHEN jobs.status = 'running' OR NOT EXISTS (SELECT 1 FROM runs WHERE job_id = ${jobId}) THEN 'pending'
            ELSE jobs.status
          END)
      END`,
    })
    .where(eq(jobs.id, jobId));
}
