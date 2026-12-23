import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { IncidentRow } from "@/components/rows";
import { Screen } from "@/components/screen";
import { Empty, List, Segments } from "@/components/ui";
import { useIncidents } from "@/lib/queries";

export default function IncidentsScreen() {
  const [status, setStatus] = useState<"open" | "resolved">("open");
  const [whose, setWhose] = useState<"all" | "mine">("all");
  const incidents = useIncidents(status, whose === "mine");
  return (
    <Screen
      top
      title="Incidents"
      query={incidents}
      controls={
        <View style={styles.filters}>
          <Segments label="Status" options={[["open", "Open"], ["resolved", "Resolved"]]} value={status} onChange={setStatus} />
          <Segments label="Handled by" options={[["all", "Everyone's"], ["mine", "Mine"]]} value={whose} onChange={setWhose} />
        </View>
      }
    >
      {incidents.data?.length ? (
        <List>{incidents.data.map((incident, index) => <IncidentRow key={incident.id} incident={incident} first={index === 0} />)}</List>
      ) : status === "open" ? (
        <Empty title={whose === "mine" ? "No open incidents for you" : "No open incidents"} text="When a monitor fails, it appears here and this phone alerts you." />
      ) : (
        <Empty title="No resolved incidents" />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({ filters: { gap: 8, marginBottom: 16 } });
