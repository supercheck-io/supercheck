import { and, desc, eq, gte } from 'drizzle-orm';
import type { DbService } from '../db/db.service';
import { monitorResults } from '../db/schema';
import { STALE_INTERVALS } from './stale-location-warning';
import { notSuperseded } from './superseded-result';

type Executor = Pick<DbService['db'], 'select'>;

/**
 * The last results of locations whose check never ran, by location. The others alone could report a recovery nobody
 * observed, or a Down that a skipped location's good result rules out, so a verdict that would change the status must
 * also hold with these. Only the last STALE_INTERVALS checks count: a location that stays away cannot hide a change.
 */
export async function lastResultsOf(
  db: Executor,
  monitor: { id: string; frequencyMinutes: number | null },
  locations: string[],
  now: Date = new Date(),
): Promise<Record<string, boolean>> {
  const since = new Date(
    now.getTime() -
      STALE_INTERVALS * Math.max(monitor.frequencyMinutes ?? 0, 5) * 60_000,
  );
  const last: Record<string, boolean> = {};
  for (const location of locations) {
    const [row] = await db
      .select({ isUp: monitorResults.isUp })
      .from(monitorResults)
      .where(
        and(
          eq(monitorResults.monitorId, monitor.id),
          eq(monitorResults.location, location),
          gte(monitorResults.checkedAt, since),
          notSuperseded,
        ),
      )
      .orderBy(desc(monitorResults.checkedAt))
      .limit(1);
    if (row) last[location] = row.isUp;
  }
  return last;
}
