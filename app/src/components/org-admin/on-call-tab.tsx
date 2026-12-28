"use client";

import Link from "next/link";

import { PanelState } from "@/components/on-call/panel-state";
import { SeveritiesInfo, SeverityCheckboxes } from "@/components/on-call/severity-checkboxes";
import { Button } from "@/components/ui/button";
import { useOnCallSave, useOnCallSettings } from "@/hooks/use-on-call";

/** Which severities page people, for every project that has not chosen its own. */
export function OnCallTab() {
  const settings = useOnCallSettings();
  const { save, pending } = useOnCallSave();
  return (
    <PanelState query={settings} what="On-call settings">
      {({ defaultSeverities }) => (
        <section aria-labelledby="org-on-call" className="space-y-3 rounded-lg border p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5"><h2 id="org-on-call" className="text-sm font-semibold">Page people for</h2><SeveritiesInfo /></div>
            <Button asChild variant="outline" size="sm"><Link href="/on-call">Open On-call</Link></Button>
          </div>
          <fieldset disabled={pending}>
            <legend className="sr-only">Default severities that page people</legend>
            <SeverityCheckboxes value={defaultSeverities} disabled={pending} onChange={(severities) => void save("PUT", "/api/on-call/settings/default", { severities }, { success: "Saved" })} />
          </fieldset>
          <p className="text-sm text-muted-foreground">Projects use this unless they choose their own. Schedules are shared by all projects; escalation policies belong to one project.</p>
        </section>
      )}
    </PanelState>
  );
}
