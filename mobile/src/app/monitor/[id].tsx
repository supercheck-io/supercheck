import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { useCheckAndWait } from "@/components/check-now";
import { CheckSheet } from "@/components/check-sheet";
import { HistoryCharts } from "@/components/history";
import { ChevronRight, Pause, Play, RefreshCw } from "@/components/icons";
import { Screen } from "@/components/screen";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Badge, Button, Dot, Facts, Heading, List, Row, Segments, Txt } from "@/components/ui";
import { confirmIdentity } from "@/lib/confirm-identity";
import { milliseconds, moment, percent, place, since } from "@/lib/format";
import { MONITOR_STATE, MONITOR_TYPE, monitorState } from "@/lib/labels";
import { useKeptItem } from "@/lib/open-item";
import { useMonitor, useMonitorHistory, useMonitorResults, useMonitorStats, useProject, useSetPaused } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { HistoryRange, MonitorResult } from "@/lib/types";
import { useNow } from "@/lib/use-now";

const RANGES = [["24h", "24h"], ["7d", "7 days"], ["30d", "30 days"]] as const;

function every(minutes: number) {
  if (minutes === 1) return "Every minute";
  if (minutes < 60) return `Every ${minutes} minutes`;
  if (minutes === 1440) return "Once a day";
  return minutes % 60 === 0 ? (minutes === 60 ? "Every hour" : `Every ${minutes / 60} hours`) : `Every ${minutes} minutes`;
}

export default function MonitorScreen() {
  useNow();
  const { id } = useLocalSearchParams<{ id: string }>();
  useKeptItem("monitor", id);
  const toast = useToast();
  const colors = useColors();
  const { can } = useProject();
  const [range, setRange] = useState<HistoryRange>("24h");
  const [asking, setAsking] = useState(false);
  const [opened, setOpened] = useState<MonitorResult | null>(null);
  const query = useMonitor(id);
  const stats = useMonitorStats(id);
  const history = useMonitorHistory(id, range);
  const results = useMonitorResults(id);
  const setPaused = useSetPaused(id);
  const monitor = query.data;
  const check = useCheckAndWait(id, monitor?.lastCheckAt);
  // The history names every maintenance window, also the one still running at its end.
  const inMaintenance = history.data?.data.maintenance.some((window) => window.end >= history.data.data.to) ?? false;
  const state = monitor && monitorState({ ...monitor, inMaintenance });
  const type = monitor && (MONITOR_TYPE[monitor.type] ?? { label: "Monitor" });
  const heartbeat = monitor?.type === "heartbeat";
  const uptime = stats.data?.data.period30d.uptimePercentage;

  const change = async (paused: boolean) => {
    if (paused && !(await confirmIdentity("Pause this monitor"))) return;
    setPaused.mutate(paused, {
      onSuccess: () => toast.done(paused ? "Monitor paused" : "Monitor resumed"),
      onError: toast.failed,
      onSettled: () => setAsking(false),
    });
  };

  // The key keeps React from turning Resume into Check now: the native layout would keep the width of a button that is alone.
  const footer = !monitor || !can.updateMonitors ? null : state === "paused" ? (
    <Button key="resume" primary label="Resume" icon={Play} busy={setPaused.isPending} onPress={() => void change(false)} share />
  ) : (
    <>
      {heartbeat ? null : <Button primary label={check.busy ? "Checking" : "Check now"} icon={RefreshCw} busy={check.busy} onPress={check.start} share />}
      <Button label="Pause" icon={Pause} onPress={() => setAsking(true)} share />
    </>
  );

  return (
    <Screen query={query} refresh={() => Promise.all([stats.refetch(), history.refetch(), results.refetch()])} footer={footer}>
      {monitor && state && type ? (
        <>
          <Txt kind="title" accessibilityRole="header">{monitor.name}</Txt>
          {monitor.target && !heartbeat && monitor.type !== "synthetic_test" ? <Txt color="mutedText" numberOfLines={2} selectable>{monitor.target}</Txt> : null}
          <View style={styles.badges}>
            <Badge {...MONITOR_STATE[state]} />
            <Txt kind="small" color="mutedText">{[type.label, state === "down" && monitor.lastStatusChangeAt ? since(monitor.lastStatusChangeAt) : ""].filter(Boolean).join(", ")}</Txt>
          </View>
          <Segments label="Period" options={RANGES} value={range} onChange={setRange} />
          {history.data ? (
            <HistoryCharts key={range} history={history.data.data} range={range} timing={heartbeat ? null : monitor.type === "synthetic_test" ? "Run duration" : "Response time"} />
          ) : (
            <Txt kind="small" color="mutedText" style={styles.waiting}>{history.isError ? "The history could not be loaded. Pull down to try again." : "Loading the history"}</Txt>
          )}
          <Facts
            rows={[
              ["Uptime, 30 days", uptime == null ? null : percent(uptime)],
              ["Checked", heartbeat ? null : every(monitor.frequencyMinutes)],
              ["Last check", moment(monitor.lastCheckAt)],
            ]}
          />
          {results.data?.data.length ? (
            <>
              <Heading>Recent checks</Heading>
              <List>
                {results.data.data.map((result, index) => (
                  <Row
                    key={result.id}
                    first={index === 0}
                    title={result.isUp ? "Passed" : "Failed"}
                    detail={[result.isUp ? "" : (result.details?.errorMessage ?? ""), heartbeat ? "" : place(result.location), result.isUp && result.responseTimeMs != null ? milliseconds(result.responseTimeMs) : ""].filter(Boolean).join(", ")}
                    left={<Dot color={result.isUp ? "success" : "failure"} />}
                    badge={<Txt kind="small" color="mutedText">{moment(result.checkedAt)}</Txt>}
                    right={<ChevronRight size={18} color={colors.mutedText} />}
                    lines={1}
                    label={[result.isUp ? "Passed" : "Failed", moment(result.checkedAt), result.isUp ? "" : (result.details?.errorMessage ?? ""), heartbeat ? "" : place(result.location)].filter(Boolean).join(", ")}
                    onPress={() => setOpened(result)}
                  />
                ))}
              </List>
            </>
          ) : null}
        </>
      ) : null}
      {opened && monitor ? <CheckSheet monitorId={id} type={monitor.type} result={opened} onClose={() => setOpened(null)} /> : null}
      {asking && monitor ? (
        <Sheet title={`Pause ${monitor.name}?`} text="It is not checked, and nobody is alerted, until someone resumes it." onClose={() => setAsking(false)}>
          <Button primary label="Pause monitor" busy={setPaused.isPending} onPress={() => void change(true)} />
          <Button label="Cancel" onPress={() => setAsking(false)} />
        </Sheet>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  badges: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10, marginTop: 12, marginBottom: 18 },
  waiting: { paddingVertical: 28, textAlign: "center" },
});
