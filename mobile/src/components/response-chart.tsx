import { useMemo, useState } from "react";
import { PanResponder, StyleSheet, useWindowDimensions, View } from "react-native";
import Svg, { Line, Path } from "react-native-svg";

import { X } from "@/components/icons";
import { Heading, Txt } from "@/components/ui";
import { clock, milliseconds, moment, plural } from "@/lib/format";
import { useColors } from "@/lib/theme";
import type { HistoryRange, MonitorHistory } from "@/lib/types";

const WIDTH = 340;
const HEIGHT = 110;
/** The largest text of the scale: larger numbers would take the room of the chart. */
const LABEL_SCALE = 1.4;
/** Room for "200 ms" or "0.5 s". */
const SCALE = 58;
const MARK = 14;

type History = MonitorHistory["data"];
type Bucket = History["buckets"][number];

/** The top of the scale: twice a round step (1, 2 or 5), so the line in the middle is a round number too. */
export function scaleTop(highest: number): number {
  const half = Math.max(1, highest) / 2;
  const unit = 10 ** Math.floor(Math.log10(half));
  return 2 * unit * ([1, 2, 5, 10].find((step) => step * unit >= half) ?? 10);
}

const share = (at: number, { from, to }: Pick<History, "from" | "to">) => Math.min(1, Math.max(0, (at - from) / Math.max(1, to - from)));

/** An SVG path with a gap where nothing was measured. */
export function toPath({ from, to, buckets }: Pick<History, "from" | "to" | "buckets">, top: number): string {
  let pen = "M";
  return buckets
    .map((bucket) => {
      if (bucket.avgMs === null) {
        pen = "M";
        return "";
      }
      const point = `${pen}${(share(bucket.t, { from, to }) * WIDTH).toFixed(1)} ${(HEIGHT - (bucket.avgMs / top) * HEIGHT).toFixed(1)}`;
      pen = "L";
      return point;
    })
    .join("");
}

/** Stretches of failed checks as shares of the width. Neighbours are one stretch, so a long outage is one mark. */
export function failedSpans({ from, to, buckets, bucketMs }: Pick<History, "from" | "to" | "buckets" | "bucketMs">): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let joined = false;
  for (const bucket of buckets) {
    if (!bucket.total) continue; // No check in between does not end an outage.
    const failed = bucket.up < bucket.total;
    const end = share(bucket.t + bucketMs, { from, to });
    if (failed && joined) spans.at(-1)!.end = end;
    else if (failed) spans.push({ start: share(bucket.t, { from, to }), end });
    joined = failed;
  }
  return spans;
}

function describe(bucket: Bucket, range: HistoryRange) {
  const failed = bucket.total - bucket.up;
  return [
    range === "24h" ? clock(bucket.t) : moment(bucket.t),
    bucket.avgMs === null ? "" : milliseconds(bucket.avgMs),
    failed ? (failed === bucket.total ? `${plural(failed, "check")} failed` : `${failed} of ${plural(bucket.total, "check")} failed`) : "",
  ].filter(Boolean).join(", ");
}

const isAcross = ({ dx, dy }: { dx: number; dy: number }) => Math.abs(dx) >= 6 && Math.abs(dx) > Math.abs(dy);

const axis = (value: number) => (value >= 1000 ? `${value / 1000} s` : `${value} ms`);

/**
 * Response times with a scale, the failed checks, and a cursor to read one point. Only the line is SVG: it is stretched
 * to the width of the screen, which would stretch words and marks too.
 */
export function ResponseChart({ title, history, range, ago }: { title: string; history: History; range: HistoryRange; ago: string }) {
  const colors = useColors();
  const textScale = Math.min(useWindowDimensions().fontScale, LABEL_SCALE);
  const [width, setWidth] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  // Only what was measured can be read: the cursor steps over the rest.
  const points = useMemo(() => history.buckets.filter((bucket) => bucket.total > 0), [history.buckets]);
  const responder = useMemo(() => {
    const point = (x: number) => {
      if (!width || !points.length) return;
      const at = history.from + Math.min(1, Math.max(0, x / width)) * (history.to - history.from);
      setCursor(points.reduce((best, bucket) => (Math.abs(bucket.t - at) < Math.abs(best.t - at) ? bucket : best)).t);
    };
    return PanResponder.create({
      // A tap reads a point. Only a sideways drag is kept: any other movement goes to the page, which scrolls.
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_event, gesture) => isAcross(gesture),
      onPanResponderMove: (event, gesture) => {
        if (isAcross(gesture)) point(event.nativeEvent.locationX);
      },
      onPanResponderRelease: (event, { dx, dy }) => {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) point(event.nativeEvent.locationX);
      },
      onPanResponderTerminationRequest: (_event, gesture) => !isAcross(gesture),
      onShouldBlockNativeResponder: () => false,
    });
  }, [history.from, history.to, points, width]);

  const average = history.summary.avgResponseTimeMs;
  const top = scaleTop(Math.max(...history.buckets.map((bucket) => bucket.avgMs ?? 0)));
  const path = toPath(history, top);
  if (average === null || !path) return null;
  const spans = failedSpans(history);
  // New data can take the point away; the cursor goes with it.
  const index = points.findIndex((bucket) => bucket.t === cursor);
  const chosen = points[index];
  const step = (by: number) => setCursor(points[Math.min(points.length - 1, Math.max(0, index < 0 ? points.length - 1 : index + by))]!.t);
  const summary = `${milliseconds(average)} on average`;
  const labels = [top, top / 2, 0];
  return (
    <>
      <Heading>{title}</Heading>
      <Txt kind="small" color={chosen ? "text" : "mutedText"} style={styles.reading}>{chosen ? describe(chosen, range) : summary}</Txt>
      <View style={styles.chart}>
        <View style={[styles.scale, { width: SCALE * textScale }]}>
          {labels.map((value) => <Txt key={value} numberOfLines={1} kind="small" color="mutedText" maxFontSizeMultiplier={LABEL_SCALE} style={[styles.label, { top: (1 - value / top) * HEIGHT - 10 * textScale }]}>{axis(value)}</Txt>)}
        </View>
        <View
          style={styles.plot}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={`${title}, ${summary}${spans.length ? `, checks failed ${spans.length === 1 ? "once" : `${spans.length} times`}` : ""}`}
          accessibilityHint="Swipe up or down to read each point"
          accessibilityValue={{ text: chosen ? describe(chosen, range) : "" }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => step(event.nativeEvent.actionName === "increment" ? 1 : -1)}
          {...responder.panHandlers}
        >
          {/* Nothing in here takes the touch, so its place is always measured from the left edge of the chart. */}
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {spans.map(({ start, end }) => <View key={start} style={[styles.failed, { left: `${start * 100}%`, width: `${Math.max(0.6, (end - start) * 100)}%`, backgroundColor: colors.failureWash }]} />)}
            <Svg width="100%" height={HEIGHT + 4} viewBox={`0 -2 ${WIDTH} ${HEIGHT + 4}`} preserveAspectRatio="none" style={styles.svg}>
              {labels.map((value) => <Line key={value} x1={0} y1={(1 - value / top) * HEIGHT} x2={WIDTH} y2={(1 - value / top) * HEIGHT} stroke={colors.border} vectorEffect="non-scaling-stroke" />)}
              <Path d={path} fill="none" stroke={colors.blue} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            </Svg>
            {width ? spans.map(({ start, end }) => (
              <View key={start} style={[styles.mark, { left: Math.min(width - MARK, Math.max(0, ((start + end) / 2) * width - MARK / 2)) }]}><X size={MARK} color={colors.failureText} strokeWidth={3} /></View>
            )) : null}
            {chosen && width ? (
              <>
                <View style={[styles.cursor, { left: share(chosen.t, history) * width - 0.5, backgroundColor: colors.text }]} />
                {chosen.avgMs === null ? null : <View style={[styles.dot, { left: share(chosen.t, history) * width - 5, top: (1 - chosen.avgMs / top) * HEIGHT - 5, backgroundColor: colors.blue, borderColor: colors.page }]} />}
              </>
            ) : null}
          </View>
        </View>
      </View>
      <View style={[styles.ends, { marginLeft: SCALE * textScale + 8 }]}>
        <Txt kind="small" color="mutedText">{ago}</Txt>
        <Txt kind="small" color="mutedText">Now</Txt>
      </View>
      {spans.length ? (
        <View style={styles.legend}>
          <X size={MARK} color={colors.failureText} strokeWidth={3} />
          <Txt kind="small" color="mutedText">Failed checks</Txt>
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  reading: { marginBottom: 14 },
  chart: { flexDirection: "row", gap: 8, height: HEIGHT },
  scale: { height: HEIGHT },
  label: { position: "absolute", right: 0 },
  plot: { flex: 1, height: HEIGHT },
  svg: { position: "absolute", top: -2 },
  failed: { position: "absolute", top: 0, height: HEIGHT, borderRadius: 2 },
  mark: { position: "absolute", top: HEIGHT - MARK / 2 },
  cursor: { position: "absolute", top: 0, width: 1, height: HEIGHT },
  dot: { position: "absolute", width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  ends: { flexDirection: "row", justifyContent: "space-between", marginTop: 12 },
  legend: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 },
});
