import { StyleSheet, View } from "react-native";

import { ResponseChart } from "@/components/response-chart";
import { Heading, Txt } from "@/components/ui";
import { percent } from "@/lib/format";
import { useColors, type ColorName } from "@/lib/theme";
import type { HistoryRange, MonitorHistory } from "@/lib/types";

const BARS: Record<HistoryRange, number> = { "24h": 48, "7d": 42, "30d": 30 };
const AGO: Record<HistoryRange, string> = { "24h": "24 hours ago", "7d": "7 days ago", "30d": "30 days ago" };

type History = MonitorHistory["data"];
export type Bar = "up" | "down" | "maintenance" | "none";

/** Joins the server's fine buckets into bars wide enough to see on a phone. One failed check colours the bar. */
export function toBars({ from, to, buckets, maintenance }: Pick<History, "from" | "to" | "buckets" | "maintenance">, count: number): Bar[] {
  const width = (to - from) / count;
  const bars = Array.from({ length: count }, (_, index): Bar => {
    const start = from + index * width;
    return maintenance.some((window) => window.start < start + width && window.end > start) ? "maintenance" : "none";
  });
  for (const bucket of buckets) {
    if (!bucket.total) continue;
    const index = Math.min(count - 1, Math.max(0, Math.floor((bucket.t - from) / width)));
    if (bars[index] === "maintenance") continue;
    if (bucket.up < bucket.total) bars[index] = "down";
    else if (bars[index] === "none") bars[index] = "up";
  }
  return bars;
}

const BAR_COLOR: Record<Bar, ColorName> = { up: "success", down: "failure", maintenance: "purple", none: "muted" };

export function HistoryCharts({ history, range, timing }: { history: History; range: HistoryRange; timing: string | null }) {
  const colors = useColors();
  const bars = toBars(history, BARS[range]);
  const total = history.buckets.reduce((sum, bucket) => sum + bucket.total, 0);
  const up = history.buckets.reduce((sum, bucket) => sum + bucket.up, 0);
  return (
    <>
      <Heading>Availability</Heading>
      {total ? (
        <>
          <View accessible accessibilityRole="image" accessibilityLabel={`${percent((up / total) * 100)} of checks passed since ${AGO[range]}`} style={styles.bars}>
            {bars.map((bar, index) => <View key={index} style={[styles.bar, { backgroundColor: colors[BAR_COLOR[bar]] }]} />)}
          </View>
          <View style={styles.ends}>
            <Txt kind="small" color="mutedText">{AGO[range]}</Txt>
            <Txt kind="small" color="mutedText">Now</Txt>
          </View>
        </>
      ) : (
        <Txt color="mutedText">No checks in this period.</Txt>
      )}
      {timing ? <ResponseChart title={timing} history={history} range={range} ago={AGO[range]} /> : null}
    </>
  );
}

const styles = StyleSheet.create({
  bars: { flexDirection: "row", gap: 2, height: 38 },
  bar: { flex: 1, borderRadius: 2 },
  ends: { flexDirection: "row", justifyContent: "space-between", marginTop: 6 },
});
