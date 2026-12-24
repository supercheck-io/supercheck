import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { DbService } from '../db/db.service';
import { monitorResults } from '../db/schema';

type Executor = Pick<DbService['db'], 'update'>;

/**
 * Marks stored checks that never decided the monitor's status, because a newer check was judged first or their
 * cycle had already closed. They stay in the history, but the next check must not continue their alert counters.
 */
export async function markSuperseded(
  executor: Executor,
  monitorId: string,
  executionGroupId: string,
  only?: SQL,
): Promise<void> {
  await executor
    .update(monitorResults)
    .set({
      details: sql`coalesce(${monitorResults.details}, '{}'::jsonb) || '{"superseded": true}'::jsonb`,
    })
    .where(
      and(
        eq(monitorResults.monitorId, monitorId),
        eq(monitorResults.executionGroupId, executionGroupId),
        only,
      ),
    );
}

/** The checks whose counters a new one may continue. */
export const notSuperseded = sql`${monitorResults.details} -> 'superseded' is distinct from 'true'::jsonb`;
