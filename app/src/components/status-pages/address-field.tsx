"use client";

import { useId } from "react";
import { Check, CircleAlert, Loader2 } from "lucide-react";

import { InfoHint, InfoHintText } from "@/components/status-pages/info-hint";
import { Label } from "@/components/ui/label";
import { useStatusPageAddress } from "@/hooks/use-status-page-address";
import { ADDRESS_MAX } from "@/lib/status-pages/address";
import { cn } from "@/lib/utils";

/** The chosen name of a status page under the status page domain, checked while someone types. Empty keeps only the generated one. */
export function AddressField({ value, onChange, domain, statusPageId, saved, error, hint, disabled = false }: {
  value: string;
  onChange: (value: string) => void;
  /** The status page domain of this install. */
  domain: string;
  statusPageId?: string;
  /** The address the page has now. */
  saved?: string | null;
  /** What the save answered; shown until the value changes. */
  error?: string;
  hint?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const check = useStatusPageAddress(value, { statusPageId, saved });
  const problem = error ?? (check.state === "problem" ? check.message : undefined);
  const leaves = saved && value !== saved;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        <Label htmlFor={id}>Address</Label>
        <InfoHint label="Address details" title="Address">
          <InfoHintText>
            Where visitors open the page. Every page also keeps its generated address, so links you shared before keep working.
          </InfoHintText>
        </InfoHint>
      </div>
      <div
        className={cn(
          "flex h-9 w-full min-w-0 items-center rounded-md border border-input bg-transparent text-base shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30 md:text-sm",
          problem && "border-destructive",
          disabled && "opacity-50",
        )}
      >
        <input
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value.toLowerCase().replace(/\s+/g, "-"))}
          placeholder="harbor-goods"
          maxLength={ADDRESS_MAX}
          disabled={disabled}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={Boolean(problem)}
          aria-describedby={`${id}-domain ${id}-state`}
          className="h-full w-0 min-w-0 flex-1 bg-transparent pl-3 outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <span id={`${id}-domain`} className="max-w-[55%] truncate pl-1 pr-3 text-muted-foreground">.{domain}</span>
      </div>
      <div id={`${id}-state`} role="status" className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        {problem ? (
          <span className="flex items-center gap-1.5 text-failure"><CircleAlert aria-hidden="true" className="h-4 w-4 shrink-0" />{problem}</span>
        ) : check.state === "free" ? (
          <span className="flex items-center gap-1.5 text-success"><Check aria-hidden="true" className="h-4 w-4 shrink-0" />{check.message}</span>
        ) : check.state === "checking" ? (
          <span className="flex items-center gap-1.5 text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" />{check.message}</span>
        ) : (
          <span className="text-muted-foreground">{check.message ?? "Leave it empty to use only the generated address."}</span>
        )}
        {problem && check.suggestion && !disabled && (
          <button type="button" onClick={() => onChange(check.suggestion!)} className="rounded-sm underline underline-offset-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
            Use {check.suggestion}
          </button>
        )}
        {!problem && hint && <span className="text-muted-foreground">{hint}</span>}
      </div>
      {leaves && (
        <p className="text-sm text-muted-foreground">
          After you save, {saved}.{domain} no longer opens this page. Nobody else can take it for 30 days.
        </p>
      )}
    </div>
  );
}
