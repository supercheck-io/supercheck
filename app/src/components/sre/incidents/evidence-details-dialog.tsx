"use client";

import type { ReactNode } from "react";
import { format } from "date-fns";
import { Clock, Code2, ExternalLink, FileSearch, FileText, ScrollText, ShieldCheck, type LucideIcon } from "lucide-react";
import type { SreIncidentDetail } from "@/actions/sre-incidents";
import { Button } from "@/components/ui/button";
import { FormSheet, FormSheetBody, FormSheetContent, FormSheetDescription, FormSheetFooter, FormSheetHeader, FormSheetTitle, FormSheetTrigger } from "@/components/ui/form-sheet";
import { IconChip } from "@/components/ui/icon-chip";
import { isSafeEvidenceSourceUri } from "@/lib/sre/evidence-source-uri";
import { cn } from "@/lib/utils";
import { ACTION_ICON } from "@/lib/action-icons";

/** `children` replaces the default "View" button as the sheet trigger (for example a citation chip). */
/** Saved incident evidence, or the evidence a Copilot reply cited. */
type EvidenceDetailsItem = Pick<
  SreIncidentDetail["evidence"][number],
  "title" | "summary" | "sourceUri" | "citationQuery" | "rawContentExcerpt"
> & { observedAt: Date | string | null };

function Section({ icon: Icon, iconClass, label, children }: { icon: LucideIcon; iconClass: string; label: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Icon className={cn("h-3.5 w-3.5 shrink-0", iconClass)} aria-hidden="true" />
        {label}
      </h3>
      {children}
    </section>
  );
}

export function EvidenceDetailsDialog({ item, children }: { item: EvidenceDetailsItem; children?: React.ReactNode }) {
  const external = /^https?:/i.test(item.sourceUri);
  const observed = item.observedAt ? new Date(item.observedAt) : null;
  return (
    <FormSheet>
      <FormSheetTrigger asChild>
        {children ?? <Button variant="ghost" size="sm" aria-label={`View evidence: ${item.title}`}>View</Button>}
      </FormSheetTrigger>
      <FormSheetContent>
        <FormSheetHeader className="flex-row items-start gap-3">
          <IconChip icon={FileSearch} tone="ai" size="md" />
          <div className="min-w-0 space-y-1">
            <FormSheetTitle>{item.title}</FormSheetTitle>
            <FormSheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="inline-flex items-center gap-1" suppressHydrationWarning>
                <Clock className="h-3.5 w-3.5 text-type-purple" aria-hidden="true" />
                {observed && !Number.isNaN(observed.getTime()) ? `Observed ${format(observed, "MMM d, yyyy, h:mm:ss a")}` : "Observed time not recorded"}
              </span>
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                Saved copy, viewing it does not query the provider again
              </span>
            </FormSheetDescription>
          </div>
        </FormSheetHeader>
        <FormSheetBody className="space-y-4 text-sm">
          <Section icon={FileText} iconClass="text-type-sky" label="Summary">
            <p className="whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-3">{item.summary || "No summary recorded."}</p>
          </Section>
          {item.citationQuery && (
            <Section icon={Code2} iconClass="text-type-teal" label="Query reference">
              <pre className="whitespace-pre-wrap break-all rounded-md border bg-muted/30 p-3 font-mono text-xs">{item.citationQuery}</pre>
            </Section>
          )}
          {item.rawContentExcerpt && (
            <Section icon={ScrollText} iconClass="text-type-indigo" label="Saved excerpt">
              <pre className="whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-3 font-mono text-xs">{item.rawContentExcerpt}</pre>
            </Section>
          )}
        </FormSheetBody>
        {isSafeEvidenceSourceUri(item.sourceUri) && (
          <FormSheetFooter className="gap-3 sm:justify-between">
            {external ? <p className="text-xs text-muted-foreground">The source may need provider sign-in or access to its private network.</p> : <span />}
            <Button asChild variant="outline" size="sm" className="shrink-0">
              <a href={item.sourceUri} target={external ? "_blank" : undefined} rel={external ? "noopener noreferrer" : undefined}>
                Open original source
                <ExternalLink className={`h-3.5 w-3.5 ${ACTION_ICON.open}`} aria-hidden="true" />
              </a>
            </Button>
          </FormSheetFooter>
        )}
      </FormSheetContent>
    </FormSheet>
  );
}
