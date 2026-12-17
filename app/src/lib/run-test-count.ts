/**
 * Tests a run executed, from the per-test outcomes the worker stored on the run (metadata.testStatuses).
 * Null when none were stored (older runs, k6, single-test runs); callers then fall back to the job's current links,
 * so editing a job's tests later does not rewrite what an earlier run executed.
 */
export function executedTestCount(testStatuses: unknown): number | null {
  if (!testStatuses || typeof testStatuses !== "object" || Array.isArray(testStatuses)) return null;
  const n = Object.keys(testStatuses).length;
  return n > 0 ? n : null;
}
