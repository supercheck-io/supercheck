import { sql } from "drizzle-orm";

import type { MonitorStatus } from "@/db/schema";
import { liveMonitor } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

/**
 * Of these monitors, the ones that are down only because their checks cannot run, each with its status before that.
 * Nobody saw an outage, so a status page must not show one.
 * The row that set the status has the time of the monitor's last check: a later row can be a late location of an earlier
 * check, which changes no status.
 */
export async function checkedStatuses(monitorIds: string[], executor: Pick<typeof db, "execute"> = db): Promise<Map<string, MonitorStatus>> {
  if (!monitorIds.length) return new Map();
  const rows = await executor.execute<{ id: string; status: MonitorStatus | null }>(sql`
    SELECT m.id, last.details->>'statusBefore' AS status
    FROM monitors m
    CROSS JOIN LATERAL (
      SELECT r.details FROM monitor_results r
      WHERE r.monitor_id = m.id AND r.checked_at = m.last_check_at AND r.details->>'notChecked' = 'true' LIMIT 1
    ) last
    WHERE m.id IN (${sql.join(monitorIds.map((id) => sql`${id}::uuid`), sql`, `)})
      AND ${liveMonitor("m")} AND m.status = 'down'
  `);
  return new Map([...rows].map((row) => [row.id, row.status ?? "pending"]));
}
