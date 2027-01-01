import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { runs } from "@/db/schema";
import { runSaysNothingSql } from "@/lib/run-status-filter";

/**
 * The one definition of "finished" behind Pass rate and Average duration, used by the job page and the Runs
 * analytics tabs so the two screens show the same value for the same job and period.
 * Finished = passed, failed or error. Left out: blocked, queued and running runs, and those a user cancelled or a worker restart cut off.
 * Server only (it imports the DB schema): the job page repeats the rate formula in job-detail.tsx for the client.
 */
/** SQL: this run is finished. `status` is the run's (or k6 run's) status column; why it ended is read from the parent run. */
export function finishedRunSql(status: SQLWrapper): SQL {
  return sql`(${status} in ('passed', 'failed', 'error') and not ${runSaysNothingSql()})`;
}

/** SQL: average duration in ms over finished runs that have one. */
export function avgFinishedDurationSql(status: SQLWrapper, durationMs: SQLWrapper): SQL<number | null> {
  return sql<number | null>`avg(${durationMs}) filter (where ${finishedRunSql(status)} and ${durationMs} > 0)`;
}

/** Percentage rounded to one decimal; 0 when nothing has finished. */
export function passRateOfFinished(passed: number, finished: number): number {
  return finished > 0 ? Math.round((passed / finished) * 1000) / 10 : 0;
}

/** SQL: the time a run counts at for a period (a run that never started falls back to when it was created). */
export const runTimeSql = sql`coalesce(${runs.startedAt}, ${runs.createdAt})`;

/** SQL: the run falls in the last `days` days. One exact cutoff (now minus days*24h) for the job page and both analytics routes. */
export function runInLastDaysSql(days: number): SQL {
  // An ISO string: a Date bound to a raw SQL expression (no column type to map it) is sent as Date.toString().
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  return sql`${runTimeSql} >= ${since}::timestamptz`;
}
