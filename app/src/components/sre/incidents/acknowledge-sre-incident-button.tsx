"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BellRing, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { acknowledgeSreIncident } from "@/actions/sre-incident-lifecycle";
import { Button } from "@/components/ui/button";
import { ON_CALL_QUERY_KEY, useIncidentPaging } from "@/hooks/use-on-call";
import { useProjectContext } from "@/hooks/use-project-context";
import {
  getSreIncidentDetailQueryKey,
  getSreIncidentTimelineQueryKey,
  getSreIncidentsQueryKey,
} from "@/lib/sre/query-keys";

export function AcknowledgeSreIncidentButton({ incidentId, number }: { incidentId: string; number: number }) {
  const { projectId } = useProjectContext();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);

  const { data } = useIncidentPaging(incidentId, { enabled: true, live: true });
  const group = [{ id: incidentId, number }, ...(data?.paging?.others ?? [])].slice(0, 50);

  const acknowledgeAll = async () => {
    setPending(true);
    const failed: string[] = [];
    for (const item of group) {
      const result = await acknowledgeSreIncident({ incidentId: item.id }).catch(() => null);
      if (!result?.success) failed.push(`#${item.number}`);
    }
    setPending(false);
    if (failed.length) toast.error(`Could not acknowledge ${failed.join(", ")}`);
    else toast.success("All incidents acknowledged");
    await Promise.all([
      [...ON_CALL_QUERY_KEY, projectId], getSreIncidentsQueryKey(projectId),
      ...group.flatMap(({ id }) => [getSreIncidentDetailQueryKey(projectId, id), getSreIncidentTimelineQueryKey(projectId, id)]),
    ].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
  };

  const acknowledge = async () => {
    setPending(true);
    const result = await acknowledgeSreIncident({ incidentId }).catch(() => null).finally(() => setPending(false));
    if (!result?.success) {
      toast.error(result?.error ?? "Failed to acknowledge incident");
      return;
    }
    toast.success(result.message);
    await Promise.allSettled(
      [
        getSreIncidentDetailQueryKey(projectId, incidentId),
        getSreIncidentTimelineQueryKey(projectId, incidentId),
        getSreIncidentsQueryKey(projectId),
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
  };

  return (
    <>
    <Button size="sm" onClick={acknowledge} disabled={pending}>
      {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <BellRing className="h-4 w-4" />}
      Acknowledge
    </Button>
    {group.length > 1 && <Button size="sm" variant="outline" onClick={acknowledgeAll} disabled={pending}>Acknowledge all ({group.length})</Button>}
    </>
  );
}
