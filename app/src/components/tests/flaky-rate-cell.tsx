import { cn } from "@/lib/utils";

// Below this many runs a rate is noise, so the cell shows the counts instead.
export const FLAKY_MIN_RUNS = 5;
// At or above this share of runs the rate gets the warning tone.
export const FLAKY_WARN_RATE = 0.1;

/** Share of recent job runs in which the test passed only after a retry. */
export function FlakyRateCell({ runs, flakyRuns }: { runs?: number | null; flakyRuns: number }) {
  // null: the stats query failed, as opposed to a test that simply has no recorded runs.
  if (runs === null) {
    return <span className="text-sm text-muted-foreground">Unavailable</span>;
  }
  if (!runs) {
    return <span className="text-sm text-muted-foreground">No data</span>;
  }
  const detail = `${flakyRuns} of ${runs} runs passed only after a retry`;
  if (runs < FLAKY_MIN_RUNS) {
    return (
      <span className="text-sm text-muted-foreground" title={detail}>
        {flakyRuns}/{runs} runs
      </span>
    );
  }
  const rate = flakyRuns / runs;
  return (
    <span
      className={cn("text-sm", rate >= FLAKY_WARN_RATE ? "font-medium text-warning" : "text-muted-foreground")}
      title={detail}
    >
      {Math.round(rate * 100)}%
    </span>
  );
}
