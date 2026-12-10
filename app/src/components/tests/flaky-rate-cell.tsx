import { InfoPopover } from "@/components/ui/info-popover";
import { cn } from "@/lib/utils";

// Below this many runs the rate is noise, so it is shown muted and never warns.
export const FLAKY_MIN_RUNS = 5;
// At or above this share of runs the rate gets the warning tone.
export const FLAKY_WARN_RATE = 0.1;

function Empty({ reason }: { reason: string }) {
  return (
    <span className="text-sm text-muted-foreground" title={reason}>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{reason}</span>
    </span>
  );
}

/** Share of recent job runs in which the test passed only after a retry, as "rate of N runs". */
export function FlakyRateCell({
  runs,
  flakyRuns,
  type,
}: {
  runs?: number | null;
  flakyRuns: number;
  type?: string;
}) {
  // k6 runs have no retries, so a performance test is never flaky.
  if (type === "performance") return <Empty reason="Not tracked for performance tests" />;
  // null: the stats query failed, as opposed to a test that simply has no recorded runs.
  if (runs === null) return <Empty reason="Flaky rate could not be loaded" />;
  if (!runs) return <Empty reason="No job runs in the last 30 days" />;

  const rate = flakyRuns / runs;
  const reliable = runs >= FLAKY_MIN_RUNS;
  const warn = reliable && rate >= FLAKY_WARN_RATE;
  const detail = `${flakyRuns} of ${runs} ${runs === 1 ? "run" : "runs"} passed only after a retry${
    reliable ? "" : `; too few runs for a reliable rate (${FLAKY_MIN_RUNS} or more)`
  }`;
  return (
    <span className="whitespace-nowrap text-sm tabular-nums" title={detail}>
      <span className={cn(warn ? "font-medium text-warning" : reliable ? "text-foreground" : "text-muted-foreground")}>
        {Math.round(rate * 100)}%
      </span>
      <span className="text-xs text-muted-foreground">
        {" "}
        of {runs} {runs === 1 ? "run" : "runs"}
      </span>
      {reliable ? null : <span className="sr-only">, too few runs for a reliable rate</span>}
    </span>
  );
}

/** The ⓘ beside the Flaky (30d) header. */
export function FlakyRateInfo() {
  return (
    <InfoPopover
      label="About the flaky rate"
      title="Flaky rate (30 days)"
      description="How often this test failed and then passed on a retry, in job runs of the last 30 days."
      bullets={[
        `Shown muted below ${FLAKY_MIN_RUNS} runs: too few to trust the rate.`,
        `Amber from ${Math.round(FLAKY_WARN_RATE * 100)}%: the test likely depends on timing or data.`,
        "Playground runs are not counted. Performance tests have no retries, so they are not tracked.",
      ]}
      learnMoreHref="https://supercheck.io/docs/app/automate/tests#flaky-rate"
      align="end"
    />
  );
}
