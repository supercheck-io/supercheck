import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { ChevronDown, ChevronRight, CircleCheck, CircleMinus, CircleX, TriangleAlert } from "@/components/icons";
import { Picture } from "@/components/picture";
import { Button, List, Row, Txt, type Icon } from "@/components/ui";
import { plural, shortTime } from "@/lib/format";
import { useColors, type ColorName } from "@/lib/theme";
import type { Run, RunTest, TestStatus } from "@/lib/types";

const STATUS: Record<TestStatus, { icon: Icon; icons: ColorName; label: string; count: string }> = {
  failed: { icon: CircleX, icons: "failure", label: "Failed", count: "failed" },
  flaky: { icon: TriangleAlert, icons: "warning", label: "Passed on another try", count: "flaky" },
  passed: { icon: CircleCheck, icons: "success", label: "Passed", count: "passed" },
  skipped: { icon: CircleMinus, icons: "mutedText", label: "Skipped", count: "skipped" },
};
/** A newer server may name one that this build does not know. */
const UNKNOWN = { icon: CircleMinus, icons: "mutedText" as ColorName, label: "" };
const BAR: [TestStatus, ColorName][] = [["passed", "success"], ["flaky", "warning"], ["failed", "failure"]];
/** Rows shown before "Show all". Failed tests come first and are always among them. */
const SHOWN = 12;

/** Every test of the run's report. The bar and the list come from the same numbers. */
export function TestList({ report }: { report: NonNullable<Run["report"]> }) {
  const colors = useColors();
  const { counts, tests } = report;
  const total = counts.passed + counts.flaky + counts.failed + counts.skipped;
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(() => tests.findIndex(hasMore));
  const first = Math.max(SHOWN, tests.filter((test) => test.status === "failed").length);
  // One hidden row is not worth a button.
  const shown = all || tests.length <= first + 1 ? tests : tests.slice(0, first);
  const summary = (["passed", "failed", "flaky", "skipped"] as const).filter((status) => counts[status] || status === "passed").map((status) => `${counts[status]} ${STATUS[status].count}`).join(", ");
  return (
    <>
      <View accessible accessibilityRole="image" accessibilityLabel={`${plural(total, "test")}: ${summary}`}>
        <View style={[styles.progress, { backgroundColor: colors.muted }]}>
          {BAR.map(([status, color]) => (counts[status] ? <View key={status} style={{ flex: counts[status], backgroundColor: colors[color] }} /> : null))}
          {counts.skipped ? <View style={{ flex: counts.skipped }} /> : null}
        </View>
        <Txt kind="small" color="mutedText">{summary}</Txt>
      </View>
      <List>
        {shown.map((test, index) => {
          const { icon: StatusIcon, icons, label } = STATUS[test.status] ?? UNKNOWN;
          const expanded = open === index;
          const Chevron = expanded ? ChevronDown : ChevronRight;
          const time = test.status !== "skipped" && test.durationMs != null ? shortTime(test.durationMs) : "";
          return (
            <View key={index}>
              <Row
                first={index === 0}
                title={test.title}
                detail={[test.status === "passed" ? "" : label, time, test.group].filter(Boolean).join(", ") || undefined}
                label={[test.title, label, time, test.group].filter(Boolean).join(", ")}
                left={<StatusIcon size={20} color={colors[icons]} />}
                right={hasMore(test) ? <Chevron size={18} color={colors.mutedText} /> : null}
                expanded={hasMore(test) ? expanded : undefined}
                onPress={hasMore(test) ? () => setOpen(expanded ? -1 : index) : undefined}
              />
              {expanded ? (
                <View style={styles.failure}>
                  {test.message ? <Txt kind="small" selectable>{test.message}</Txt> : null}
                  {test.screenshotUrl ? <Picture path={test.screenshotUrl} caption="Screenshot at the moment it failed" /> : null}
                </View>
              ) : null}
            </View>
          );
        })}
      </List>
      {shown.length < tests.length ? <Button label={`Show ${tests.length === total ? "all " : ""}${plural(tests.length, "test")}`} onPress={() => setAll(true)} /> : null}
      {tests.length < total && shown.length === tests.length ? <Txt kind="small" color="mutedText">{`The first ${tests.length} of ${total} tests. The full report has them all.`}</Txt> : null}
    </>
  );
}

const hasMore = (test: RunTest) => Boolean(test.message || test.screenshotUrl);

const styles = StyleSheet.create({
  progress: { flexDirection: "row", gap: 2, height: 8, borderRadius: 4, overflow: "hidden", marginBottom: 8 },
  failure: { gap: 12, paddingHorizontal: 14, paddingBottom: 14 },
});
