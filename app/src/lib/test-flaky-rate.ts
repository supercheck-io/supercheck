import { sql } from "drizzle-orm";
import { db } from "@/utils/db";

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
  const rows = await db.execute<{ test_id: string; runs: number; flaky_runs: number }>(sql`
    select e.key as test_id,
           count(*)::int as runs,
           (count(*) filter (where e.value->>'flaky' = 'true'))::int as flaky_runs
    from runs r
    cross join lateral jsonb_each(
      case when jsonb_typeof(r.metadata->'testRetries') = 'object' then r.metadata->'testRetries' else '{}'::jsonb end
    ) as e
    where r.project_id = ${projectId}
      and r.created_at >= now() - make_interval(days => ${FLAKY_WINDOW_DAYS})
      and e.key in (${sql.join(testIds.map((id) => sql`${id}`), sql`, `)})
    group by e.key
  `);
  return new Map(
    rows.map((row) => [row.test_id, { runs: row.runs, flakyRuns: row.flaky_runs }]),
  );
}
