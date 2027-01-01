import { and, eq, sql, type SQL } from "drizzle-orm";
import { monitorResults } from "@/db/schema";

/**
 * Missing-cycle closure writes one synthetic failed row per silent region
 * (`details.synthetic = true`, no response time). A region that reports after the
 * deadline still saves its real result, so the same (cycle, location) can hold both.
 *
 * Counters must treat that check once: the real result replaces the synthetic row.
 * The COALESCE keeps rows without details (all pre-existing data) included instead of
 * letting SQL's three-valued logic drop them.
 */
// Synthetic rows are always failed and unmeasured. Testing those cheap columns first keeps the
// jsonb `details` untouched (no detoasting) for the overwhelming majority of rows.
const isSynthetic = sql`(
  ${monitorResults.isUp} IS NOT TRUE AND ${monitorResults.responseTimeMs} IS NULL
  AND COALESCE(${monitorResults.details}->>'synthetic', '') = 'true'
)`;

const supersededSyntheticResults = sql`(
  ${isSynthetic} AND EXISTS (
    SELECT 1 FROM monitor_results sibling
    WHERE sibling.monitor_id = ${monitorResults.monitorId}
      AND sibling.execution_group_id = ${monitorResults.executionGroupId}
      AND sibling.location = ${monitorResults.location}
      AND sibling.id <> ${monitorResults.id}
      AND COALESCE(sibling.details->>'synthetic', '') <> 'true'
  )
)`;

export const excludeSupersededSyntheticResults = sql`NOT ${supersededSyntheticResults}`;

/**
 * Counts for `select(...).from(monitorResults).where(scope)`: `count(*)` minus the synthetic rows to leave out. The same
 * number as filtering them with a NOT, but that filter reads `details`, so it visits every wide row. This way the total
 * comes from an index, and only failed checks without a response time are looked at.
 */
const countWithout = (excluded: SQL) => (scope: SQL | undefined): SQL<number> =>
  sql`count(*) - (SELECT count(*) FROM ${monitorResults} WHERE ${and(scope, eq(monitorResults.isUp, false), excluded)})`.mapWith(Number);

/** The count of `excludeSupersededSyntheticResults`: a synthetic row that a real result replaced is not counted. */
export const countChecks = countWithout(supersededSyntheticResults);

/** For latency and execution-time figures: a synthetic row has no measurement at all. */
export const excludeSyntheticResults = sql`NOT ${isSynthetic}`;

/** The count of `excludeSyntheticResults`. Sums and averages of the response time need no filter: synthetic rows have none. */
export const countRealResults = countWithout(isSynthetic);

/**
 * For uptime: checks inside a maintenance window are left out of both the numerator and the denominator. The
 * rows stay for the results table and charts, which show them as maintenance. A multi-region cycle with any region
 * inside a window is left out whole: dropping only some regions would count the cycle short of its regions, as down.
 */
export const excludeMaintenanceResults = sql`(${monitorResults.inMaintenance} IS NOT TRUE AND NOT (
  ${monitorResults.executionGroupId} IS NOT NULL AND EXISTS (
    SELECT 1 FROM monitor_results muted
    WHERE muted.monitor_id = ${monitorResults.monitorId}
      AND muted.execution_group_id = ${monitorResults.executionGroupId}
      AND muted.in_maintenance
      -- A synthetic row a real result replaced does not count, as in excludeSupersededSyntheticResults.
      AND NOT (
        muted.is_up IS NOT TRUE AND muted.response_time_ms IS NULL
        AND COALESCE(muted.details->>'synthetic', '') = 'true'
        AND EXISTS (
          SELECT 1 FROM monitor_results replacement
          WHERE replacement.monitor_id = muted.monitor_id
            AND replacement.execution_group_id = muted.execution_group_id
            AND replacement.location = muted.location
            AND replacement.id <> muted.id
            AND COALESCE(replacement.details->>'synthetic', '') <> 'true'
        )
      )
  )
))`;

/**
 * For uptime: a row that only says why a check could not run (`details.notChecked`, see recordSchedulingFailure) is
 * neither up nor down. Always failed and unmeasured, so the cheap columns go first, as in isSynthetic.
 */
export const excludeUncheckedResults = sql`NOT (
  ${monitorResults.isUp} IS NOT TRUE AND ${monitorResults.responseTimeMs} IS NULL
  AND COALESCE(${monitorResults.details}->>'notChecked', '') = 'true'
)`;

/** Uptime counts: one row per check (superseded synthetic rows dropped), really checked, and not during maintenance. */
export const uptimeResults = sql`(${excludeSupersededSyntheticResults} AND ${excludeUncheckedResults} AND ${excludeMaintenanceResults})`;
