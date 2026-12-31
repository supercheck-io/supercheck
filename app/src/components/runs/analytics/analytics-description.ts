/** What the analytics tabs are for, so they are not mistaken for the job page. */
export const ANALYTICS_DESCRIPTION =
  "Trends for one job over time. For a job's current status and run history, open the job.";

/** The trend charts get at most this many runs from the API, so a longer period says which ones are drawn. */
const TREND_RUNS = 100;
export const latestRunsNote = (charted: number, total: number) =>
  charted >= TREND_RUNS && total > charted ? `, latest ${charted} runs` : "";
