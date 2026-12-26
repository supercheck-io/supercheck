const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export type RunTrendLabels = {
  /** Axis tick: "MMM d" on the first point of each day, empty for same-day repeats. */
  tickLabel: string;
  /** Tooltip: "MMM d, HH:mm" so same-day runs are distinguishable. */
  tooltipLabel: string;
};

/**
 * Time-aware labels for per-run trend charts. Several runs on one day would
 * otherwise repeat the same "MMM d" tick ("Oct 3, Oct 3").
 */
export function labelRunTrend(
  points: Array<{ date: string | null }>
): RunTrendLabels[] {
  let previousDay = "";
  return points.map(({ date }) => {
    const parsed = date ? new Date(date) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) {
      return { tickLabel: "", tooltipLabel: "" };
    }
    const dayLabel = `${MONTHS[parsed.getMonth()]} ${parsed.getDate()}`;
    const hh = String(parsed.getHours()).padStart(2, "0");
    const mm = String(parsed.getMinutes()).padStart(2, "0");
    const tickLabel = dayLabel === previousDay ? "" : dayLabel;
    previousDay = dayLabel;
    return { tickLabel, tooltipLabel: `${dayLabel}, ${hh}:${mm}` };
  });
}
