import { eq, sql, type SQL } from "drizzle-orm";
import { runs } from "@/db/schema";
import { RUN_CANCELLATION_MARKER, WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";

/** Status values the run list API and MCP accept. `cancelled` is a user cancellation, stored as status 'error'. */
export const RUN_STATUS_FILTERS = ["queued", "running", "passed", "failed", "error", "blocked", "cancelled"] as const;
export type RunStatusFilter = (typeof RUN_STATUS_FILTERS)[number];

export const isRunStatusFilter = (value: string): value is RunStatusFilter =>
  (RUN_STATUS_FILTERS as readonly string[]).includes(value);

/** True for a run a user cancelled. */
export const runCancelledSql = sql<boolean>`coalesce(${runs.status} = 'error' AND ${runs.errorDetails} = ${RUN_CANCELLATION_MARKER}, false)`;

/**
 * True for a run that says nothing about its job or tests: a user cancelled it or a worker restart cut it off. The
 * worker leaves the same runs out of its streaks. Pass the column when `runs` has an alias in the query.
 */
export const runSaysNothingSql = (errorDetails: SQL | typeof runs.errorDetails = runs.errorDetails) =>
  sql<boolean>`coalesce(${errorDetails} IN (${RUN_CANCELLATION_MARKER}, ${WORKER_INTERRUPTED_ERROR}), false)`;

/** `error` excludes user cancellations, so each run matches exactly one filter, as it is shown. */
export function runStatusCondition(status: RunStatusFilter): SQL {
  if (status === "cancelled") return runCancelledSql;
  if (status === "error") return sql`(${runs.status} = 'error' AND ${runs.errorDetails} IS DISTINCT FROM ${RUN_CANCELLATION_MARKER})`;
  return eq(runs.status, status);
}
