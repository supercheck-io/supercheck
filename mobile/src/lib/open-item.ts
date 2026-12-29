import { useQueryClient } from "@tanstack/react-query";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState } from "react";

import { keepLink, type LinkKind } from "@/lib/links";
import type { PushTarget } from "@/lib/notification-actions";
import { openProject, useProject } from "@/lib/queries";
import { getPreferences, getSession } from "@/lib/session";
import type { Me } from "@/lib/types";

export const SCREENS = { incident: "/incident/[id]", job: "/run/[id]", monitor: "/monitor/[id]" } as const;

/** Shows an incident, run or monitor in its own project. One this phone does not know yet, also right after a start, is looked up first. */
export function useOpenItem() {
  const router = useRouter();
  const client = useQueryClient();
  return useCallback(
    (kind: PushTarget["kind"], id: string, projectId: string) => {
      if (client.getQueryData<Me>(["me"])?.projects.some((project) => project.id === projectId)) {
        openProject(projectId);
        router.push({ pathname: SCREENS[kind], params: { id } });
      } else router.push({ pathname: "/open/[kind]/[id]", params: { kind: kind === "job" ? "run" : kind, id, projectId } });
    },
    [client, router],
  );
}

/** The session expired while this was on screen, such as after a tap on a notification: it opens again after the sign-in. */
export function useKeptItem(kind: LinkKind, id: string) {
  const { project } = useProject();
  // Ending the session forgets the project. The one on screen counts: the preferred one may be gone.
  const [projectId, setProjectId] = useState(() => getPreferences().projectId);
  if (getSession() && project && project.id !== projectId) setProjectId(project.id);
  useFocusEffect(
    useCallback(
      () => () => {
        if (!getSession()) keepLink({ pathname: "/open/[kind]/[id]", params: { kind, id, ...(projectId ? { projectId } : {}) } });
      },
      [id, kind, projectId],
    ),
  );
}
