import { sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { runs } from "@/db/schema";
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";

export const FLAKY_WINDOW_DAYS = 30;

export interface TestFlakyStats {
  runs: number;
  flakyRuns: number;
}

/**
 * Flaky stats per test over the last FLAKY_WINDOW_DAYS: job runs that recorded the test in
 * runs.metadata.testRetries, and how many of those passed only after a retry. Runs from before the
 * worker recorded retries are not counted. Scoped to the project; tests without runs are absent.
 */
export async function loadTestFlakyStats(
  projectId: string,
  testIds: string[],
): Promise<Map<string, TestFlakyStats>> {
  if (testIds.length === 0) return new Map();
  // Reads the metadata once per run, which is large and packed: OFFSET 0 keeps the type check from unpacking it a second
  // time, and `materialized` from unpacking it for every test.
  const rows = await db.execute<{ test_id: string; runs: number; flaky_runs: number }>(sql`
    with recent as materialized (
      select retries from (
        select runs.metadata->'testRetries' as retries
        from runs
        where runs.project_id = ${projectId}
          and runs.created_at >= now() - make_interval(days => ${FLAKY_WINDOW_DAYS})
          and ${liveRunOfLiveJob(runs.jobId)}
        offset 0
      ) unpacked
      where jsonb_typeof(retries) = 'object'
    )
    select entry.key as test_id,
           count(*)::int as runs,
           (count(*) filter (where entry.value->>'flaky' = 'true'))::int as flaky_runs
    from recent
    cross join lateral jsonb_each(recent.retries) as entry
    where entry.key = any(array[${sql.join(testIds.map((id) => sql`${id}`), sql`, `)}]::text[])
    group by entry.key
  `);
  return new Map(
    rows.map((row) => [row.test_id, { runs: row.runs, flakyRuns: row.flaky_runs }]),
  );
}
