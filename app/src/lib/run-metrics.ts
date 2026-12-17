import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { runCancelledSql } from "@/lib/run-status-filter";

/**
 * The one definition of "finished" behind Pass rate and Average duration, used by the job page and the Runs
 * analytics tabs so the two screens show the same value for the same job and period.
 * Finished = passed, failed or error, not a user cancellation. Blocked, cancelled, queued and running are left out.
 */
export const FINISHED_RUN_STATUSES = ["passed", "failed", "error"] as const;

export const PASS_RATE_INFO = {
  title: "How pass rate is calculated",
  description: "The share of finished runs in the period that passed.",
  bullets: [
    "Finished runs are passed, failed and error runs",
    "Cancelled, blocked, queued and running runs are left out",
    "Counts every trigger: manual, schedule and API",
  ],
} as const;

/** SQL: this run is finished. `status` is the run's (or k6 run's) status column; cancellation is read from the parent run. */
export function finishedRunSql(status: SQLWrapper): SQL {
  return sql`(${status} in ('passed', 'failed', 'error') and not ${runCancelledSql})`;
}

/** SQL: average duration in ms over finished runs that have one. */
export function avgFinishedDurationSql(status: SQLWrapper, durationMs: SQLWrapper): SQL<number | null> {
  return sql<number | null>`avg(${durationMs}) filter (where ${finishedRunSql(status)} and ${durationMs} > 0)`;
}

/** Percentage rounded to one decimal; 0 when nothing has finished. */
export function passRateOfFinished(passed: number, finished: number): number {
  return finished > 0 ? Math.round((passed / finished) * 1000) / 10 : 0;
}
