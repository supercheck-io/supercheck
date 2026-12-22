import { and, desc, eq, gt, gte, sql } from "drizzle-orm";

import { monitorResults, monitors, runs } from "@/db/schema";
import { liveMonitor, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

/**
 * When the source is already back up after this failure fired, the time it recovered.
 * Covers a failure processed after its recovery (a retry, or a queue backlog), and the sweep's lost-signal case.
 * Honours the recovery threshold N like the worker: a job's last N runs since the failure all passed; a monitor is
 * up since the failure with at least N passes in a row (the worker's own counter: the aggregated state for a
 * multi-location monitor, the latest result row otherwise).
 */
export async function sourceRecoveredSince(
  sourceType: "monitor" | "job",
  sourceId: string,
  firedAt: Date,
  recoveryThreshold?: number,
  executor: Pick<typeof db, "select"> = db,
): Promise<Date | null> {
  const needed = Math.max(1, Math.floor(recoveryThreshold ?? 1) || 1);
  // Compared in SQL: these are timestamps without time zone.
  if (sourceType === "monitor") {
    const [row] = await executor
      .select({ at: monitors.lastStatusChangeAt, config: monitors.config })
      .from(monitors)
      .where(and(eq(monitors.id, sourceId), liveMonitor(), eq(monitors.status, "up"), gt(monitors.lastStatusChangeAt, firedAt)))
      .limit(1);
    if (!row?.at || needed === 1) return row?.at ?? null;
    const locationConfig = row.config?.locationConfig;
    // Mirrors the worker's isMultiLocationEvaluation from config (it also counts results per cycle, unknown here).
    const multiLocation = Boolean(locationConfig?.enabled && new Set(locationConfig.locations ?? []).size > 1);
    let passes: number;
    if (multiLocation) {
      const state = (row.config as { aggregatedAlertState?: { consecutiveSuccessCount?: unknown } } | null)?.aggregatedAlertState;
      // The stored count can predate this recovery (kept across a switch to one location and back), so it counts only
      // up to the check cycles actually run since the monitor came up.
      const [cycles] = await executor
        .select({ count: sql<number>`count(distinct coalesce(${monitorResults.executionGroupId}, ${monitorResults.id}::text))::int` })
        .from(monitorResults)
        .where(and(eq(monitorResults.monitorId, sourceId), gte(monitorResults.checkedAt, row.at)));
      passes = Math.min(typeof state?.consecutiveSuccessCount === "number" ? state.consecutiveSuccessCount : 0, cycles?.count ?? 0);
    } else {
      const [latest] = await executor
        .select({ passes: monitorResults.consecutiveSuccessCount })
        .from(monitorResults)
        .where(and(eq(monitorResults.monitorId, sourceId), gt(monitorResults.checkedAt, firedAt)))
        .orderBy(desc(monitorResults.checkedAt))
        .limit(1);
      passes = latest?.passes ?? 0;
    }
    return passes >= needed ? row.at : null;
  }
  const latest = await executor
    .select({ status: runs.status, at: runs.completedAt })
    .from(runs)
    .where(and(eq(runs.jobId, sourceId), liveRunOfLiveJob(runs.jobId), gt(runs.completedAt, firedAt)))
    .orderBy(desc(runs.completedAt))
    .limit(needed);
  // shortcut: a cancelled run inside the streak blocks this check (the worker skips it); the worker signal still resolves.
  return latest.length === needed && latest.every((run) => run.status === "passed") ? latest[0].at : null;
}
