/**
 * Tests a run executed, from the per-test outcomes the worker stored on the run (metadata.testStatuses).
 * Null when none were stored (older runs, k6, single-test runs); callers then fall back to the job's current links,
 * so editing a job's tests later does not rewrite what an earlier run executed.
 */
export function executedTestCount(testStatuses: unknown, testsNotRun?: unknown): number | null {
  if (!testStatuses || typeof testStatuses !== "object" || Array.isArray(testStatuses)) return null;
  const recorded = Object.keys(testStatuses);
  if (recorded.length === 0) return null;
  // A script that held no test is stored as failed for requirement coverage, but it did not execute.
  const notRun = new Set(Array.isArray(testsNotRun) ? testsNotRun : []);
  return recorded.filter((id) => !notRun.has(id)).length;
}
