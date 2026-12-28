import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";

import { Screen } from "@/components/screen";
import { Button, Empty } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import type { LinkKind } from "@/lib/links";
import { openProject } from "@/lib/queries";

/** A web link opened in the app: finds the project it belongs to, then shows the incident, run or monitor. */
export default function OpenLinkScreen() {
  const { kind, id } = useLocalSearchParams<{ kind: LinkKind; id: string }>();
  const router = useRouter();
  const query = useQuery({
    queryKey: ["link", kind, id],
    queryFn: ({ signal }) => api<{ projectId: string }>(`/api/mobile/open?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, { signal }),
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
          <Button label="Go to Home" onPress={() => router.dismissTo("/")} style={{ marginTop: 14, minWidth: 160 }} />
        </Empty>
      </Screen>
    );
  }
  return <Screen query={projectId ? { ...query, data: undefined } : query}>{null}</Screen>;
}
