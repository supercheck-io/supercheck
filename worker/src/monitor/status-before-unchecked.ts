import { and, desc, eq, sql } from 'drizzle-orm';
import type { DbService } from '../db/db.service';
import { monitorResults, type MonitorStatus } from '../db/schema';

type Executor = Pick<DbService['db'], 'select'>;

/**
 * The status a check goes on from. A monitor with no location left to run in is set down by the app without a check
 * (recordSchedulingFailure in app/src/lib/monitor-scheduling-failure.ts), which nobody is alerted about. So its next
 * real check goes on from the status before that, which the app keeps in `details.statusBefore`.
 * `executionGroupId`: this check, whose own results are stored already.
 */
export async function statusToGoOnFrom(
  db: Executor,
  monitor: { id: string; status: MonitorStatus },
  executionGroupId: string,
): Promise<MonitorStatus> {
  if (monitor.status !== 'down') return monitor.status;
  const [last] = await db
    .select({ details: monitorResults.details })
    .from(monitorResults)
    .where(
      and(
        eq(monitorResults.monitorId, monitor.id),
        sql`${monitorResults.executionGroupId} is distinct from ${executionGroupId}`,
      ),
    )
    .orderBy(desc(monitorResults.checkedAt))
    .limit(1);
  return last?.details?.notChecked === true
    ? (last.details.statusBefore ?? 'pending')
    : monitor.status;
}
