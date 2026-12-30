"use client";

import { useState } from "react";
import { ListOrdered, Pencil, Plus, Send, Trash2 } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { ConfirmDelete } from "@/components/on-call/confirm-delete";
import { testPageText, usedForText } from "@/components/on-call/format";
import type { PanelProps } from "@/components/on-call/on-call-tabs";
import { PanelState } from "@/components/on-call/panel-state";
import { PolicyForm } from "@/components/on-call/policy-form";
import { PolicySteps } from "@/components/on-call/policy-steps";
import { SeveritiesInfo, SeverityBadge, SeverityCheckboxes, severitiesText } from "@/components/on-call/severity-checkboxes";
import { RowActionsMenu } from "@/components/status-pages/row-actions-menu";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { TableBadge } from "@/components/ui/table-badge";
import { useOnCallSave, usePolicies, type Person, type Policy } from "@/hooks/use-on-call";

export function PoliciesPanel({ canConfigure, header }: PanelProps) {
  const policies = usePolicies();
  const { save, pending } = useOnCallSave();
  const [editing, setEditing] = useState<Policy | "new" | null>(null);
  const [deleting, setDeleting] = useState<Policy | null>(null);
  const saveSeverities = (severities: string[] | null) => void save("PUT", "/api/on-call/settings", { severities }, { success: "Saved" });
  const create = canConfigure ? <Button type="button" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New policy</Button> : undefined;

  return (
    <div className="space-y-4">
      {header(policies.data?.policies.length ? create : undefined)}
      <PanelState query={policies} what="Escalation policies">
        {({ policies: list, severities, defaultSeverities, usesDefault }) => list.length === 0 ? (
          <DashboardEmptyState
            className="min-h-[420px]"
            title="No escalation policy yet"
            description="A policy says who is paged first, and who is next when nobody acknowledges the incident. Without one, nobody is paged."
            icon={<ListOrdered className="h-10 w-10" />}
            action={create}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border px-4 py-3">
            {/* The help is outside the fieldset, which would switch it off for people who may only read. */}
            <span className="flex items-center gap-1.5 text-sm font-medium max-sm:w-full"><span aria-hidden>Page for</span><SeveritiesInfo /></span>
            <fieldset className="contents" disabled={!canConfigure || pending}>
              <legend className="sr-only">Which severities page someone</legend>
              <RadioGroup
                className="flex flex-wrap items-center gap-x-5 gap-y-2 max-sm:w-full max-sm:flex-col max-sm:items-start"
                aria-label="Which severities page someone"
                value={usesDefault ? "default" : "own"}
                disabled={!canConfigure || pending}
                onValueChange={(value) => saveSeverities(value === "default" ? null : severities)}
              >
                <label className="flex flex-wrap items-center gap-2 text-sm"><RadioGroupItem value="default" aria-label={`Organization default: ${severitiesText(defaultSeverities)}`} />Organization default{defaultSeverities.map((severity) => <SeverityBadge key={severity} severity={severity} />)}</label>
                <label className="flex items-center gap-2 text-sm"><RadioGroupItem value="own" />Choose for this project</label>
              </RadioGroup>
              {!usesDefault && <SeverityCheckboxes value={severities} disabled={!canConfigure || pending} onChange={saveSeverities} />}
            </fieldset>
            </div>
            <ul className="divide-y rounded-lg border">
              {list.map((policy) => (
                <li key={policy.id} className="flex flex-wrap items-center gap-x-3 gap-y-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2"><p className="min-w-0 break-words text-sm font-medium">{policy.name}</p>{!usedForText(policy) && <TableBadge tone="neutral">Not used</TableBadge>}</div>
                    {usedForText(policy) && <p className="truncate text-xs text-muted-foreground" title={usedForText(policy)}>{usedForText(policy)}</p>}
                  </div>
                  {canConfigure && (
                    <>
                      <Button type="button" variant="outline" size="sm" className="max-sm:order-last max-sm:w-full" aria-label={`Send test page for ${policy.name}`} disabled={pending} onClick={() => void save<{ people: Person[] }>("POST", `/api/on-call/policies/${policy.id}/test`, undefined, { success: testPageText })}><Send className="h-4 w-4" />Send test page</Button>
                      <RowActionsMenu
                        label={`Actions for ${policy.name}`}
                        actions={[
                          { label: "Edit", icon: Pencil, tone: "edit", onSelect: () => setEditing(policy) },
                          { label: "Delete", icon: Trash2, destructive: true, onSelect: () => setDeleting(policy) },
                        ]}
                      />
                    </>
                  )}
                  <div className="basis-full"><PolicySteps policy={policy} /></div>
                </li>
              ))}
            </ul>
          </>
        )}
      </PanelState>
      {editing && <PolicyForm key={editing === "new" ? "new" : editing.id} policy={editing === "new" ? undefined : editing} policies={policies.data?.policies ?? []} onClose={() => setEditing(null)} />}
      {deleting && (
        <ConfirmDelete
          title={`Delete “${deleting.name}”?`}
          description={usedForText(deleting) ? `New incidents of ${usedForText(deleting) === "Whole project" ? "this project" : usedForText(deleting)} no longer page anyone through it. Pages already in progress finish.` : "Pages already in progress finish."}
          action="Delete policy"
          onClose={() => setDeleting(null)}
          onConfirm={() => void save("DELETE", `/api/on-call/policies/${deleting.id}`, undefined, { success: "Policy deleted" })}
        />
      )}
    </div>
  );
}
