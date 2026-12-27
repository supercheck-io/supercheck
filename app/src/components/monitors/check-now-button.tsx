"use client";

import { useEffect, useId, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ACTION_ICON } from "@/lib/action-icons";
import { cn } from "@/lib/utils";

// The phone app's numbers: a result takes from a second to over a minute.
const ASK_AGAIN_MS = 3_000;
const GIVE_UP_MS = 120_000;

/** When the newest result of any location was checked; 0 when there is none yet. */
async function newestResultAt(monitorId: string): Promise<number> {
  const response = await fetch(`/api/monitors/${monitorId}/results?page=1&limit=1`);
  if (!response.ok) throw new Error("Could not start the check");
  const { data } = (await response.json()) as { data: { checkedAt: string }[] };
  return data[0] ? new Date(data[0].checkedAt).getTime() : 0;
}

/** Runs the monitor's check now and stays busy until its result is in. */
export function CheckNowButton({ monitorId, disabledReason, onResult }: { monitorId: string; disabledReason?: string; onResult: () => void }) {
  const [busy, setBusy] = useState(false);
  const reasonId = useId();
  // Bumped when a wait ends or the button goes away, so late answers are ignored.
  const run = useRef(0);
  const deadline = useRef<number | undefined>(undefined);

  const stop = () => {
    run.current += 1;
    window.clearTimeout(deadline.current);
  };
  useEffect(() => stop, []);

  const check = async () => {
    if (busy || disabledReason) return;
    setBusy(true);
    const current = ++run.current;
    const finish = () => {
      stop();
      setBusy(false);
      onResult();
    };
    let started = false;
    // From the click, so a request that hangs cannot keep the button busy either.
    deadline.current = window.setTimeout(() => {
      finish();
      if (started) toast.info("The check is taking longer than usual. The result will appear here.");
      else toast.error("Could not start the check. Try again.");
    }, GIVE_UP_MS);
    try {
      // Read from the server, not the screen or the browser clock: either can let an older check end the wait.
      const before = await newestResultAt(monitorId);
      if (current !== run.current) return;
      started = true;
      const response = await fetch(`/api/monitors/${monitorId}/check`, { method: "POST" });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || "Could not start the check");
      }
      while (current === run.current) {
        await new Promise((resolve) => window.setTimeout(resolve, ASK_AGAIN_MS));
        if (current !== run.current) return;
        // One failed read does not end the wait.
        const at = await newestResultAt(monitorId).catch(() => before);
        if (current === run.current && at > before) finish();
      }
    } catch (error) {
      if (current !== run.current) return;
      stop();
      setBusy(false);
      toast.error((error as Error).message);
    }
  };

  const label = busy ? "Checking" : "Check now";
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* aria-disabled, not disabled: it stays focusable, so the reason can be reached by keyboard. */}
          <Button
            variant="outline"
            size="sm"
            onClick={check}
            aria-label={label}
            aria-busy={busy || undefined}
            aria-disabled={Boolean(disabledReason) || busy || undefined}
            {...(disabledReason && { "aria-describedby": reasonId })}
            className={cn(disabledReason && "cursor-not-allowed opacity-50")}
          >
            {busy ? <Spinner size="sm" className="2xl:mr-2" /> : <RefreshCw className={`h-4 w-4 2xl:mr-2 ${ACTION_ICON.refresh}`} />}
            <span className="hidden 2xl:inline">{label}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>{disabledReason ?? label}</TooltipContent>
      </Tooltip>
      {disabledReason && <span id={reasonId} className="sr-only">{disabledReason}</span>}
    </>
  );
}
