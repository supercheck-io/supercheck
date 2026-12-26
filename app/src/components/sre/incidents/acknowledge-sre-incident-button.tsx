"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BellRing, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { acknowledgeSreIncident } from "@/actions/sre-incident-lifecycle";
import { Button } from "@/components/ui/button";
import { ON_CALL_QUERY_KEY } from "@/hooks/use-on-call";
import { DASHBOARD_QUERY_KEY } from "@/hooks/use-dashboard";
import { useProjectContext } from "@/hooks/use-project-context";
import {
  getSreIncidentDetailQueryKey,
  getSreIncidentTimelineQueryKey,
  getSreIncidentsQueryKey,
} from "@/lib/sre/query-keys";

/** `number` names it when one of several was refused. */
type Incident = { id: string; number?: number; runId?: string };

/** Acknowledges exactly these incidents, one by one, and says which were refused. */
function useAcknowledge() {
  const { projectId } = useProjectContext();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const acknowledge = async (incidents: Incident[], onAcknowledged?: () => void) => {
    setPending(true);
    const failed: string[] = [];
    let error: string | undefined;
    let done = "";
    for (const incident of incidents) {
      const result = await acknowledgeSreIncident({ incidentId: incident.id, runId: incident.runId }).catch(() => null);
      if (result?.success) done = result.message;
      else {
        error = result?.error ?? "Failed to acknowledge incident";
        failed.push(`#${incident.number}`);
      }
    }
    setPending(false);
    const one = incidents.length === 1;
    if (error) toast.error(one ? error : `Not acknowledged: ${failed.join(", ")}. Open ${failed.length === 1 ? "it" : "them"} and try again.`);
    else toast.success(one ? done : `${incidents.length} incidents acknowledged`);
    if (!done) return;
    await Promise.allSettled(
      [
        ...incidents.flatMap(({ id }) => [getSreIncidentDetailQueryKey(projectId, id), getSreIncidentTimelineQueryKey(projectId, id)]),
        getSreIncidentsQueryKey(projectId),
        [...ON_CALL_QUERY_KEY, projectId],
        DASHBOARD_QUERY_KEY,
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
    onAcknowledged?.();
  };
  return { acknowledge, pending };
}

/** `onAcknowledged` runs once the views are fresh. */
export function AcknowledgeSreIncidentButton({ incident, onAcknowledged }: { incident: Incident; onAcknowledged?: () => void }) {
  const { acknowledge, pending } = useAcknowledge();
  return (
    <Button size="sm" onClick={() => void acknowledge([incident], onAcknowledged)} disabled={pending}>
      {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <BellRing className="h-4 w-4" />}
      Acknowledge
    </Button>
  );
}

/** Belongs under the list of these incidents, so nobody answers for one they did not see. */
export function AcknowledgeAllButton({ incidents }: { incidents: Incident[] }) {
  const { acknowledge, pending } = useAcknowledge();
  return (
    <Button type="button" size="sm" variant="outline" onClick={() => void acknowledge(incidents)} disabled={pending}>
      {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <BellRing className="h-4 w-4" />}
      Acknowledge all ({incidents.length})
    </Button>
  );
}
