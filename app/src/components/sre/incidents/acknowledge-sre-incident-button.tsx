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
  const [pending, setPending] = useState<"one" | "all" | null>(null);
  // The ones the Paging card lists, so this never answers for an incident the person did not see.
  const others = useIncidentPaging(incidentId, { enabled: true, live: true }).data?.paging?.others ?? [];

  const acknowledge = async (which: "one" | "all", incidents: { id: string; number: number }[]) => {
    setPending(which);
    const failed: string[] = [];
    let done = "";
    for (const incident of incidents) {
      const result = await acknowledgeSreIncident({ incidentId: incident.id }).catch(() => null);
      if (result?.success) done = result.message;
      else failed.push(which === "one" ? (result?.error ?? "Failed to acknowledge incident") : `#${incident.number}`);
    }
    setPending(null);
    if (failed.length) toast.error(which === "one" ? failed[0] : `Not acknowledged: ${failed.join(", ")}. Open ${failed.length === 1 ? "it" : "them"} and try again.`);
    else toast.success(which === "one" ? done : `${incidents.length} incidents acknowledged`);
    if (!done) return;
    await Promise.allSettled(
      [
        ...incidents.flatMap(({ id }) => [getSreIncidentDetailQueryKey(projectId, id), getSreIncidentTimelineQueryKey(projectId, id)]),
        getSreIncidentsQueryKey(projectId),
        [...ON_CALL_QUERY_KEY, projectId],
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
  };

  const self = { id: incidentId, number };
  return (
    <>
      <Button size="sm" onClick={() => void acknowledge("one", [self])} disabled={pending !== null}>
        {pending === "one" ? <Loader2 className="h-4 w-4 animate-spin" /> : <BellRing className="h-4 w-4" />}
        Acknowledge
      </Button>
      {others.length > 0 && (
        <Button size="sm" variant="outline" onClick={() => void acknowledge("all", [self, ...others])} disabled={pending !== null}>
          {pending === "all" ? <Loader2 className="h-4 w-4 animate-spin" /> : <BellRing className="h-4 w-4" />}
          Acknowledge all ({others.length + 1})
        </Button>
      )}
    </>
  );
}
