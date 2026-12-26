"use client";

import Link from "next/link";

import { PanelState } from "@/components/on-call/panel-state";
import { SeverityCheckboxes } from "@/components/on-call/severity-checkboxes";
import { Button } from "@/components/ui/button";
import { useOnCallSave, useOnCallSettings } from "@/hooks/use-on-call";

/** Which severities page people, for every project that has not chosen its own. */
export function OnCallTab() {
  const settings = useOnCallSettings();
  const { save, pending } = useOnCallSave();
  return (
    <PanelState query={settings} what="On-call settings">
      {({ defaultSeverities }) => (
        <div className="divide-y rounded-lg border">
          <fieldset className="space-y-3 p-4" disabled={pending}>
            <legend className="sr-only">Default severities that page people</legend>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <span className="text-sm font-medium" aria-hidden>Page people for</span>
              <SeverityCheckboxes value={defaultSeverities} disabled={pending} onChange={(severities) => void save("PUT", "/api/on-call/settings/default", { severities }, { success: "Saved" })} />
            </div>
            <p className="text-sm text-muted-foreground">Projects use this unless they choose their own. When you add a severity, open incidents of that severity from the last 2 days that nobody acknowledged are paged too.</p>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3 p-4">
            <p className="min-w-0 flex-1 basis-56 text-sm text-muted-foreground">Schedules are shared by all projects. Each project has its own escalation policies.</p>
            <Button asChild variant="outline" size="sm"><Link href="/on-call">Open On-call</Link></Button>
          </div>
        </div>
      )}
    </PanelState>
  );
}
