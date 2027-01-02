import { useState } from "react";
import { useSignedInUserId } from "@/components/shell-bootstrap";
import { useOpenedProjectId } from "@/hooks/use-project-context";

/**
 * Names what this tab keeps for later (drafts, list filters) after the project and the person, so the next person to
 * sign in here never gets it. Fixed while the view is open, as the draft is written once more when the page is left.
 */
export function useDraftScope(): string | undefined {
  const projectId = useOpenedProjectId();
  const currentUserId = useSignedInUserId();
  const [userId] = useState(currentUserId);
  return userId ? `${projectId}:${userId}` : projectId;
}
