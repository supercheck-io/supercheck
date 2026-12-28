import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";

import { Screen } from "@/components/screen";
import { useToast } from "@/components/toast";
import { Button, Empty } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { keepLink, type LinkKind } from "@/lib/links";
import { openProject, useMe } from "@/lib/queries";
import { getSession } from "@/lib/session";
import { openWebPage } from "@/lib/web-page";

/** A web link opened in the app: finds the project it belongs to, then shows the incident, run or monitor. */
export default function OpenLinkScreen() {
  const { kind, id } = useLocalSearchParams<{ kind: LinkKind; id: string }>();
  const router = useRouter();
  const toast = useToast();
  const me = useMe();
  const query = useQuery({
    queryKey: ["link", kind, id],
    queryFn: async ({ signal }) => {
      try {
        const found = await api<{ projectId: string }>(`/api/mobile/open?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, { signal });
        // Someone who was just added to the project: the next screen needs it in the list.
        if (me.data && !me.data.projects.some((project) => project.id === found.projectId)) {
          const { data } = await me.refetch({ throwOnError: true });
          // Without it the next screen would ask in another project.
          if (!data?.projects.some((project) => project.id === found.projectId)) throw new ApiError("Could not find the project of this link. Try again.", 503);
        }
        return found;
      } catch (error) {
        // The session had expired, which closes this screen; any request can be the first to find out. The link opens after the sign-in.
        if (!getSession()) keepLink({ pathname: "/open/[kind]/[id]", params: { kind, id } });
        throw error;
      }
    },
    retry: (count, error) => !(error instanceof ApiError) && count < 2,
  });
  const projectId = query.data?.projectId;
  useEffect(() => {
    if (!projectId) return;
    openProject(projectId);
    router.replace({ pathname: kind === "incident" ? "/incident/[id]" : kind === "run" ? "/run/[id]" : "/monitor/[id]", params: { id } });
  }, [id, kind, projectId, router]);
  if (query.error instanceof ApiError && query.error.status === 404) {
    return (
      <Screen>
        <Empty title="This link cannot be opened" text="What it shows was deleted, or your account has no access to it.">
          {/* The web still shows some that the app does not, such as in a project that is being deleted. */}
          {kind === "run" || kind === "monitor" ? <Button primary label="Open in the browser" onPress={() => void openWebPage(`/report/${kind}/${encodeURIComponent(id)}`).catch(() => toast.failed(new Error("Could not open the page")))} style={{ marginTop: 14, minWidth: 220 }} /> : null}
          <Button label="Go to Home" onPress={() => router.dismissTo("/")} style={{ marginTop: 8, minWidth: 220 }} />
        </Empty>
      </Screen>
    );
  }
  return <Screen query={projectId ? { ...query, data: undefined } : query}>{null}</Screen>;
}
