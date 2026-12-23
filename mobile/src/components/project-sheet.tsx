import { Check } from "@/components/icons";
import { Sheet } from "@/components/sheet";
import { List, Row } from "@/components/ui";
import { openProject, useProject } from "@/lib/queries";
import { useColors } from "@/lib/theme";

export function ProjectSheet({ onClose }: { onClose: () => void }) {
  const colors = useColors();
  const { me, projectId } = useProject();
  return (
    <Sheet title="Switch project" onClose={onClose}>
      <List>
        {me.data?.projects.map((project, index) => (
          <Row
            key={project.id}
            first={index === 0}
            title={project.name}
            detail={project.organizationName}
            selected={project.id === projectId}
            right={project.id === projectId ? <Check size={20} color={colors.text} /> : null}
            onPress={() => {
              openProject(project.id);
              onClose();
            }}
          />
        ))}
      </List>
    </Sheet>
  );
}
