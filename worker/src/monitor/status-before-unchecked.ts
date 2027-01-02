import { and, eq, sql } from 'drizzle-orm';
import type { DbService } from '../db/db.service';
import { monitorResults, type MonitorStatus } from '../db/schema';

type Executor = Pick<DbService['db'], 'select'>;

/**
 * The status a check goes on from. A monitor with no location left to run in is set down by the app without a check
 * (recordSchedulingFailure in app/src/lib/monitor-scheduling-failure.ts), which nobody is alerted about. So its next
 * real check goes on from the status before that, which the app keeps in `details.statusBefore`.
 * The row that set the status has the time of the monitor's last check. Once a real check is judged, that time is the
 * check's own, also when its results were stored before the row.
 */
export async function statusToGoOnFrom(
  db: Executor,
  monitor: { id: string; status: MonitorStatus; lastCheckAt: Date | null },
): Promise<MonitorStatus> {
  if (monitor.status !== 'down' || !monitor.lastCheckAt) return monitor.status;
  const [row] = await db
    .select({ details: monitorResults.details })
    .from(monitorResults)
    .where(
      and(
        eq(monitorResults.monitorId, monitor.id),
        eq(monitorResults.checkedAt, monitor.lastCheckAt),
        sql`${monitorResults.details}->>'notChecked' = 'true'`,
      ),
    )
    .limit(1);
  return row?.details?.notChecked === true
    ? (row.details.statusBefore ?? 'pending')
    : monitor.status;
}
