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
  // Probes only the requested ids in each run's testRetries instead of expanding every entry.
  const rows = await db.execute<{ test_id: string; runs: number; flaky_runs: number }>(sql`
    select t.id as test_id,
           count(*)::int as runs,
           (count(*) filter (where runs.metadata->'testRetries'->t.id->>'flaky' = 'true'))::int as flaky_runs
    from runs
    cross join unnest(array[${sql.join(testIds.map((id) => sql`${id}`), sql`, `)}]::text[]) as t(id)
    where runs.project_id = ${projectId}
      and runs.created_at >= now() - make_interval(days => ${FLAKY_WINDOW_DAYS})
      and ${liveRunOfLiveJob(runs.jobId)}
      and jsonb_typeof(runs.metadata->'testRetries') = 'object'
      and runs.metadata->'testRetries' ? t.id
    group by t.id
  `);
  return new Map(
    rows.map((row) => [row.test_id, { runs: row.runs, flakyRuns: row.flaky_runs }]),
  );
}
