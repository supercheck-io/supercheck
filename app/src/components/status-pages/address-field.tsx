"use client";

import { useEffect, useState, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";

import { checkStatusPageAddress } from "@/actions/check-status-page-address";
import { InfoHint, InfoHintText } from "@/components/status-pages/info-hint";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import { cn } from "@/lib/utils";
import { ADDRESS_HOLD_DAYS, ADDRESS_TAKEN_MESSAGE, addressProblem } from "@/lib/status-pages/address";

type AddressFieldProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** The domain all status pages live under. */
  domain: string;
  /** For a page that exists: its id and the address it has now. */
  page?: { id: string; address: string | null };
  /** What a save or the form said about this field. Replaces the live result until the value changes. */
  error?: string;
  disabled?: boolean;
  onBlur?: () => void;
  ref?: Ref<HTMLInputElement>;
};

/** The status page address, checked while typing. One line below always says what is known, so nothing moves. */
export function AddressField({ id, value, onChange, domain, page, error, disabled, onBlur, ref }: AddressFieldProps) {
  const projectId = useOpenedProjectId();
  const saved = page?.address ?? "";
  // The value the person stopped at, so neither an error nor a request comes for every letter.
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 400);
    return () => clearTimeout(timer);
  }, [value]);

  const changed = value !== "" && value !== saved;
  const waiting = changed && settled !== value;
  const check = useQuery({
    // With the error: after a save that was refused, the earlier "free" is old, and the new answer names a free one.
    queryKey: ["status-page-address", projectId, page?.id, settled, error],
    queryFn: () => checkStatusPageAddress({ address: settled, statusPageId: page?.id }, projectId),
    enabled: !disabled && changed && !waiting,
    gcTime: 0,
    retry: false,
  });
  const result = changed && !waiting && check.data?.success ? check.data : null;
  const problem = error ?? (!changed || waiting ? null : (addressProblem(value) ?? (result && !result.free ? (result.message ?? ADDRESS_TAKEN_MESSAGE) : null)));
  const suggestion = result && !result.free ? result.suggestion : null;
  const checking = !problem && changed && (waiting || check.isLoading);
  const noteId = `${id}-note`;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        <Label htmlFor={id}>Address</Label>
        <InfoHint label="Address details" title="Address">
          <InfoHintText>
            Where visitors open the page. Leave it empty for a random address. After a change, the old address keeps opening the page for {ADDRESS_HOLD_DAYS} days.
          </InfoHintText>
        </InfoHint>
      </div>
      <div
        className={cn(
          "flex h-9 w-full min-w-0 items-center rounded-md border border-input shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
          problem && "border-destructive ring-destructive/20 dark:ring-destructive/40",
          disabled && "opacity-50",
        )}
      >
        <input
          id={id}
          ref={ref}
          value={value}
          onChange={(event) => onChange(event.target.value.toLowerCase().replace(/\s+/g, "-"))}
          onBlur={onBlur}
          disabled={disabled}
          placeholder="acme-status"
          maxLength={255}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={Boolean(problem)}
          aria-describedby={`${id}-domain ${noteId}`}
          className="h-full min-w-0 flex-1 bg-transparent pl-3 text-base outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed md:text-sm"
        />
        <span id={`${id}-domain`} title={`.${domain}`} className="max-w-[40%] shrink-0 sm:max-w-[55%] truncate pr-3 text-base text-muted-foreground md:text-sm">
          .{domain}
        </span>
      </div>
      <div className="flex min-h-5 flex-wrap items-center gap-x-2 text-xs">
        <p id={noteId} role="status" className={cn("flex items-center gap-1", problem ? "text-failure" : "text-muted-foreground")}>
          {problem ? (
            problem
          ) : checking ? (
            <>
              <Loader2 className="size-3 animate-spin" aria-hidden="true" /> Checking…
            </>
          ) : result?.free ? (
            <>
              <CheckCircle2 className="size-3 text-success" aria-hidden="true" /> This address is free.
            </>
          ) : changed ? (
            "We could not check this address. Saving checks it again."
          ) : value === "" ? (
            "Empty: the page gets a random address."
          ) : (
            "Visitors open the page here."
          )}
        </p>
        {suggestion && !waiting ? (
          <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => onChange(suggestion)}>
            Use {suggestion}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
