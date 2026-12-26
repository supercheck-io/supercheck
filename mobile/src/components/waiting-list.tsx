import { useRouter } from "expo-router";

import { Dot, List, Row } from "@/components/ui";
import { openProject } from "@/lib/queries";
import type { OnCall } from "@/lib/types";

/** Incidents this person was asked to take, in any project. Nobody has acknowledged them. */
export function WaitingList({ waiting }: { waiting: OnCall["waiting"] }) {
  const router = useRouter();
  return (
    <List>
      {waiting.map((incident, index) => (
        <Row
          key={incident.id}
          first={index === 0}
          title={`Waiting for you: ${incident.title}`}
          detail={`In ${incident.project.name}, #${incident.number}, severity ${incident.severity.slice(3)}`}
          left={<Dot color="failure" />}
          onPress={() => {
            openProject(incident.project.id);
            router.push({ pathname: "/incident/[id]", params: { id: incident.id } });
          }}
        />
      ))}
    </List>
  );
}
