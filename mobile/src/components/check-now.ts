import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useToast } from "@/components/toast";
import { useCheckNow, useProject } from "@/lib/queries";

const ASK_AGAIN_MS = 3_000;
const GIVE_UP_MS = 120_000;

/** Runs a monitor's check now and stays busy until its result is in, which takes from a second to over a minute. */
export function useCheckAndWait(monitorId: string, lastCheckAt: string | null | undefined) {
  const toast = useToast();
  const client = useQueryClient();
  const { projectId } = useProject();
  const check = useCheckNow(monitorId);
  const [waiting, setWaiting] = useState<{ since: string | null; until: number } | null>(null);
  // Done as soon as a newer result than the one on screen has arrived.
  const busy = check.isPending || (waiting !== null && waiting.since === (lastCheckAt ?? null));

  useEffect(() => {
    if (!waiting || !busy) return;
    const timer = setInterval(() => {
      if (Date.now() < waiting.until) return void client.invalidateQueries({ queryKey: ["project", projectId] });
      setWaiting(null);
      toast.done("The result is taking longer than usual. It will show here when it is in.");
    }, ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [waiting, busy, client, projectId, toast]);

  const start = () =>
    check.mutate(undefined, {
      onSuccess: () => setWaiting({ since: lastCheckAt ?? null, until: Date.now() + GIVE_UP_MS }),
      onError: toast.failed,
    });
  return { busy, start };
}
