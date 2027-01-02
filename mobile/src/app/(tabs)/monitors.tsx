import { useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";

import { ClipboardList } from "@/components/icons";
import { MonitorRow } from "@/components/rows";
import { Screen } from "@/components/screen";
import { Button, Empty, List, Segments } from "@/components/ui";
import { monitorState, type MonitorState } from "@/lib/labels";
import { DAY_LIMIT, useMonitorDays, useMonitors, useProject } from "@/lib/queries";
import { MAX_TEXT_SCALE, TEXT, useColors } from "@/lib/theme";
import { useNow } from "@/lib/use-now";
import { useSettled } from "@/lib/use-settled";

type Filter = "all" | Exclude<MonitorState, "pending">;
const FILTERS = [["all", "All"], ["down", "Down"], ["up", "Up"], ["planned", "Planned"], ["paused", "Paused"]] as const;
const NONE: Record<Filter, string> = { all: "No monitors yet", down: "No monitors are down", up: "No monitors are up", planned: "No monitors are in maintenance", paused: "No monitors are paused" };
const ORDER: MonitorState[] = ["down", "pending", "up", "planned", "paused"];
const SHOWN = DAY_LIMIT;

export default function MonitorsScreen() {
  // How long a monitor is down moves on, also when nothing else changed.
  useNow();
  const colors = useColors();
  const router = useRouter();
  const monitors = useMonitors();
  const { me, project } = useProject();
  const { state, tap } = useLocalSearchParams<{ state?: string; tap?: string }>();
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  // A tap on a number on Home sets the filter, once per tap. An old search would hide what the number counted.
  const asked = state && `${state} ${tap}`;
  const [seen, setSeen] = useState<string | undefined>();
  if (asked !== seen) {
    setSeen(asked);
    const wanted = FILTERS.find(([key]) => key === state);
    if (wanted) {
      setFilter(wanted[0]);
      setSearch("");
    }
  }
  const shown = useMemo(() => {
    const words = search.trim().toLowerCase();
    return (monitors.data ?? [])
      .map((monitor) => ({ monitor, state: monitorState(monitor) }))
      .filter((item) => (filter === "all" || item.state === filter) && (!words || `${item.monitor.name} ${item.monitor.target}`.toLowerCase().includes(words)))
      .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.monitor.name.localeCompare(b.monitor.name));
  }, [monitors.data, filter, search]);
  // All of them when they fit in one question, so a filter or a search asks nothing new.
  const listed = monitors.data && monitors.data.length <= DAY_LIMIT ? monitors.data : shown.slice(0, SHOWN).map((item) => item.monitor);
  const days = useMonitorDays(useSettled(listed.map((monitor) => monitor.id).join(",")));
  // Null keeps the room of the bars while they load; undefined shows the row without them.
  const missing = days.isPending || days.isPlaceholderData ? null : undefined;
  // Without a project the list is never asked for.
  if (!project) {
    return (
      <Screen top title="Monitors" query={me}>
        <Empty title="No project yet" text="Create a project on the web, or ask a colleague to invite you." />
      </Screen>
    );
  }
  return (
    <Screen
      top
      title="Monitors"
      action={<Button small label="Runs" icon={ClipboardList} onPress={() => router.push("/runs")} />}
      query={monitors}
      refresh={listed.length ? () => days.refetch() : undefined}
      controls={
        <View style={styles.filters}>
          <TextInput
            accessibilityLabel="Search monitors"
            maxFontSizeMultiplier={MAX_TEXT_SCALE}
            placeholder="Search"
            placeholderTextColor={colors.mutedText}
            value={search}
            onChangeText={setSearch}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            style={[TEXT.body, styles.search, { color: colors.text, backgroundColor: colors.card }]}
          />
          <Segments label="State" options={FILTERS} value={filter} onChange={setFilter} />
        </View>
      }
    >
      {shown.length ? (
        <List>
          {shown.slice(0, SHOWN).map(({ monitor, state: current }, index) => (
            <MonitorRow key={monitor.id} id={monitor.id} name={monitor.name} type={monitor.type} state={current} changedAt={monitor.lastStatusChangeAt} day={days.data?.get(monitor.id) ?? missing} first={index === 0} />
          ))}
        </List>
      ) : null}
      {shown.length > SHOWN ? <Empty title={`${shown.length - SHOWN} more`} text="Search to find them." /> : null}
      {shown.length ? null : <Empty title={search.trim() ? "No monitor matches" : NONE[filter]} text={filter === "all" && !search.trim() ? "Create your first monitor on the web." : undefined} />}
    </Screen>
  );
}

const styles = StyleSheet.create({
  filters: { gap: 10, marginBottom: 16 },
  search: { borderRadius: 12, paddingHorizontal: 14, minHeight: 46 },
});
