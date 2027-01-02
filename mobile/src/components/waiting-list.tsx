import { Dot, List, Row } from "@/components/ui";
import { useOpenItem } from "@/lib/open-item";
import type { OnCall } from "@/lib/types";

/** Incidents this person was asked to take, in any project. Nobody has acknowledged them, or they did and are `asked` if they are still on it. */
export function WaitingList({ waiting }: { waiting: OnCall["waiting"] }) {
  const openItem = useOpenItem();
  return (
    <List>
      {waiting.map((incident, index) => (
        <Row
          key={incident.id}
          first={index === 0}
          title={`${incident.asked ? "Still working on this?" : "Waiting for you:"} ${incident.title}`}
          detail={`In ${incident.project.name}, #${incident.number}, severity ${incident.severity.slice(3)}`}
          left={<Dot color={incident.asked ? "warning" : "failure"} />}
          onPress={() => openItem("incident", incident.id, incident.project.id)}
        />
      ))}
    </List>
  );
}
