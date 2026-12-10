/** Deepest row a results page may reach: OFFSET scans every skipped row, so page * limit is bounded. */
export const MAX_RESULT_WINDOW = 10_000;

/** The page actually requested: a larger page size can push a deep page past the window, so it moves to the last allowed one. */
export function pageWithinResultWindow(page: number, limit: number): number {
  return Math.max(1, Math.min(page, Math.floor(MAX_RESULT_WINDOW / limit)));
}
