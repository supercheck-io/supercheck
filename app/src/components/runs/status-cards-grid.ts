/** Grid classes for the run page's status cards: seven with the Job ID card, six for a single-test run without a job. One row only where it fits beside the sidebar. */
export function statusCardsGridClass(hasJob: boolean): string {
  return hasJob ? "grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7 gap-2 mt-2" : "grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2 mt-2";
}
