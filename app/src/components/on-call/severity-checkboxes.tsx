"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { InfoPopover } from "@/components/ui/info-popover";

const SEVERITIES = ["sev1", "sev2", "sev3", "sev4"];

export function SeverityCheckboxes({ value, disabled, onChange }: { value: string[]; disabled: boolean; onChange: (severities: string[]) => void }) {
  return SEVERITIES.map((severity) => {
    const checked = value.includes(severity);
    return (
      <label key={severity} className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={checked}
          // The last one stays on: a project that pages for nothing should unlink its policy instead.
          disabled={disabled || (checked && value.length === 1)}
          onCheckedChange={(on) => onChange(on === true ? [...value, severity] : value.filter((s) => s !== severity))}
        />
        {severity.toUpperCase()}
      </label>
    );
  });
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
