"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { InfoPopover } from "@/components/ui/info-popover";
import { SEVERITY_TONES } from "@/components/sre/incidents/incident-ui";
import { TableBadge } from "@/components/ui/table-badge";
import type { SreSeverity } from "@/lib/sre/alert-severity";
import { cn } from "@/lib/utils";

const SEVERITIES: SreSeverity[] = ["sev1", "sev2", "sev3", "sev4"];

/** A severity in its colour, as on an incident. */
export const SeverityBadge = ({ severity, className }: { severity: string; className?: string }) => <TableBadge tone={SEVERITY_TONES[severity as SreSeverity]} compact className={cn("px-1.5", className)}>{severity.toUpperCase()}</TableBadge>;

export function SeverityCheckboxes({ value, disabled, onChange }: { value: string[]; disabled: boolean; onChange: (severities: string[]) => void }) {
  return (
    <div className="flex items-center gap-x-5 max-sm:w-full max-sm:justify-between max-sm:gap-x-1">
    {SEVERITIES.map((severity) => {
    const checked = value.includes(severity);
    return (
      <label key={severity} className="flex items-center gap-1.5 text-sm">
        <Checkbox
          checked={checked}
          // The last one stays on: a project that pages for nothing should unlink its policy instead.
          disabled={disabled || (checked && value.length === 1)}
          onCheckedChange={(on) => onChange(on === true ? [...value, severity] : value.filter((s) => s !== severity))}
        />
        {/* Four in one row on a phone: without the chips each box stays next to its own label. */}
        <SeverityBadge severity={severity} className="max-sm:bg-transparent max-sm:px-0 max-sm:dark:bg-transparent" />
      </label>
    );
    })}
    </div>
  );
}

export const severitiesText = (severities: string[]) => severities.map((severity) => severity.toUpperCase()).join(", ");

/** The same help beside the organization default and a project's own choice. */
export function SeveritiesInfo() {
  return (
    <InfoPopover
      label="About paged severities"
      title="Paged severities"
      bullets={[
        "Only incidents with a selected severity page someone.",
        "Organization owners and admins set the default. A project can choose its own.",
        "An incident raised to a selected severity pages someone too.",
        "When you add a severity, open incidents of that severity from the last 2 days that nobody acknowledged are paged too.",
      ]}
    />
  );
}
