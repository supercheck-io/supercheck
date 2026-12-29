import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { ReportIncident } from "@/components/report-incident";
import { IncidentRow } from "@/components/rows";
import { Screen } from "@/components/screen";
import { Empty, List, Segments, Txt } from "@/components/ui";
import { useIncidents, useProject } from "@/lib/queries";
import { useNow } from "@/lib/use-now";

export default function IncidentsScreen() {
  // The ages in the rows move on, also when nothing else changed.
  useNow();
  const [status, setStatus] = useState<"open" | "resolved">("open");
  const [whose, setWhose] = useState<"all" | "mine">("all");
  const incidents = useIncidents(status, whose === "mine");
  const { me, project } = useProject();
  // Without a project the list is never asked for.
  if (!project) {
    return (
      <Screen top title="Incidents" query={me}>
        <Empty title="No project yet" text="Create a project on the web, or ask a colleague to invite you." />
      </Screen>
    );
  }
  return (
    <Screen
      top
      title="Incidents"
      action={<ReportIncident />}
      query={incidents}
      controls={
        <View style={styles.filters}>
          {incidents.data?.truncated ? <Txt kind="small" color="mutedText">Showing only the 500 most recently updated incidents matching these filters.</Txt> : null}
          <View style={styles.row}>
            <View style={styles.status}><Segments label="Status" options={[["open", "Open"], ["resolved", "Resolved"]]} value={status} onChange={setStatus} /></View>
            <View style={styles.whose}><Segments label="Handled by" options={[["all", "All"], ["mine", "Mine"]]} value={whose} onChange={setWhose} /></View>
          </View>
        </View>
      }
    >
      {incidents.data?.rows.length ? (
        <List>{incidents.data.rows.map((incident, index) => <IncidentRow key={incident.id} incident={incident} first={index === 0} />)}</List>
      ) : status === "open" ? (
        <Empty title={whose === "mine" ? "No open incidents for you" : "No open incidents"} text="When a monitor fails, it appears here." />
      ) : (
        <Empty title="No resolved incidents" />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({ filters: { gap: 8, marginBottom: 16 }, row: { flexDirection: "row", flexWrap: "wrap", gap: 8 }, status: { flexGrow: 3, flexBasis: 180 }, whose: { flexGrow: 2, flexBasis: 120 } });
