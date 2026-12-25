"use client";

import { useState } from "react";
import { ListOrdered, Pencil, Plus, Send, Trash2 } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { ConfirmDelete } from "@/components/on-call/confirm-delete";
import { stepsText, testPageText, usedForText } from "@/components/on-call/format";
import type { PanelProps } from "@/components/on-call/on-call-tabs";
import { PanelState } from "@/components/on-call/panel-state";
import { PolicyForm } from "@/components/on-call/policy-form";
import { RowActionsMenu } from "@/components/status-pages/row-actions-menu";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InfoPopover } from "@/components/ui/info-popover";
import { TableBadge } from "@/components/ui/table-badge";
import { useOnCallSave, usePolicies, type Person, type Policy } from "@/hooks/use-on-call";

const SEVERITIES = ["sev1", "sev2", "sev3", "sev4"];

export function PoliciesPanel({ canConfigure, header }: PanelProps) {
  const policies = usePolicies();
  const { save, pending } = useOnCallSave();
  const [editing, setEditing] = useState<Policy | "new" | null>(null);
  const [deleting, setDeleting] = useState<Policy | null>(null);
  const create = canConfigure ? <Button type="button" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New policy</Button> : undefined;

  return (
    <div className="space-y-4">
      {header(policies.data?.policies.length ? create : undefined)}
      <PanelState query={policies} what="Escalation policies">
        {({ policies: list, severities }) => list.length === 0 ? (
          <DashboardEmptyState
            className="min-h-[420px]"
            title="No escalation policy yet"
            description="A policy says who is paged first, and who is next when nobody acknowledges the incident. Without one, nobody is paged."
            icon={<ListOrdered className="h-10 w-10" />}
            action={create}
          />
        ) : (
          <>
            <fieldset className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border px-4 py-3" disabled={!canConfigure || pending}>
              <legend className="sr-only">Which severities page someone</legend>
              <span className="flex items-center gap-1 text-sm font-medium" aria-hidden>Page for</span>
              {SEVERITIES.map((severity) => {
                const checked = severities.includes(severity);
                return (
                  <label key={severity} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={checked}
                      // The last one stays on: a project that pages for nothing should unlink the policy instead.
                      disabled={!canConfigure || pending || (checked && severities.length === 1)}
                      onCheckedChange={(on) => void save("PUT", "/api/on-call/settings", { severities: on === true ? [...severities, severity] : severities.filter((s) => s !== severity) }, { success: "Saved" })}
                    />
                    {severity.toUpperCase()}
                  </label>
                );
              })}
              <InfoPopover label="About paged severities" title="Paged severities" description="One setting for the whole project. When you add a severity, open incidents of that severity from the last 2 days that nobody acknowledged are paged too." />
            </fieldset>
            <ul className="divide-y rounded-lg border">
              {list.map((policy) => (
                <li key={policy.id} className="flex items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="break-words text-sm font-medium">{policy.name}</p>
                    <p className="break-words text-sm text-muted-foreground">{stepsText(policy)}</p>
                    <p className="text-xs text-muted-foreground sm:hidden">{usedForText(policy) || "Not used"}</p>
                  </div>
                  <span className="hidden max-w-[40%] truncate text-sm text-muted-foreground sm:block" title={usedForText(policy)}>
                    {usedForText(policy) || <TableBadge tone="neutral">Not used</TableBadge>}
                  </span>
                  {canConfigure && (
                    <RowActionsMenu
                      label={`Actions for ${policy.name}`}
                      actions={[
                        { label: "Send test page", icon: Send, disabled: pending, onSelect: () => void save<{ people: Person[] }>("POST", `/api/on-call/policies/${policy.id}/test`, undefined, { success: testPageText }) },
                        { label: "Edit", icon: Pencil, tone: "edit", onSelect: () => setEditing(policy) },
                        { label: "Delete", icon: Trash2, destructive: true, onSelect: () => setDeleting(policy) },
                      ]}
                    />
                  )}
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
