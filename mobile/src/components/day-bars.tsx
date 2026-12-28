import { StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { Txt } from "@/components/ui";
import { milliseconds, percent, plural } from "@/lib/format";
import { useColors, type ColorName } from "@/lib/theme";
import type { DayBar, MonitorDay } from "@/lib/types";

const BAR = 3;
const STEP = 5;
const HEIGHT = 14;
/** The height says the state too, not only the colour: a failed hour stands out above the others. */
const LOOK: Record<DayBar, [color: ColorName, height: number]> = { up: ["success", 10], down: ["failure", HEIGHT], maintenance: ["purple", 7], none: ["muted", 4] };

/** One path per colour, so a row draws four shapes and not twenty-four. */
export function barPaths(bars: DayBar[]): Partial<Record<DayBar, string>> {
  const paths: Partial<Record<DayBar, string>> = {};
  bars.forEach((bar, index) => {
    // A state this build does not know is no data.
    const state = LOOK[bar] ? bar : "none";
    const height = LOOK[state][1];
    paths[state] = `${paths[state] ?? ""}M${index * STEP} ${HEIGHT - height}h${BAR}v${height}h-${BAR}z`;
  });
  return paths;
}

/** What the bars say, for a screen reader. */
export const dayText = (day: MonitorDay) =>
  day.uptime === null
    ? "no checks in the last 24 hours"
    : [`${percent(day.uptime)} up in 24 hours`, day.failed ? plural(day.failed, "failed check") : "", day.avgResponseMs === null ? "" : `${milliseconds(day.avgResponseMs)} on average`].filter(Boolean).join(", ");

/** The last 24 hours of a monitor in a list, one bar per hour. Null while it loads: the room is kept, so the list does not jump. */
export function DayBars({ day }: { day: MonitorDay | null }) {
  const colors = useColors();
  const paths = day && barPaths(day.bars);
  const width = (day?.bars.length ?? 0) * STEP - (STEP - BAR);
  return (
    <View style={styles.row} importantForAccessibility="no-hide-descendants">
      {paths ? (
        <Svg width={width} height={HEIGHT}>
          {(Object.keys(paths) as DayBar[]).map((state) => <Path key={state} d={paths[state]} fill={colors[LOOK[state][0]]} />)}
        </Svg>
      ) : null}
      {day?.avgResponseMs != null ? <Txt kind="small" color="mutedText" numberOfLines={1}>{milliseconds(day.avgResponseMs)}</Txt> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 20, marginTop: 4 },
});
