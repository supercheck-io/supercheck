"use client";

import Link from "next/link";
import { useState } from "react";
import { ChevronsRight, Loader2, UserRoundPlus } from "lucide-react";

import { inMinutes, personName } from "@/components/on-call/format";
import { methodText, paged, PageStatus } from "@/components/on-call/page-log-panel";
import { AcknowledgeAllButton, AcknowledgeSreIncidentButton } from "@/components/sre/incidents/acknowledge-sre-incident-button";
import { useNow } from "@/components/sre/incidents/incident-age";
import { PANEL_CARD, PANEL_CONTENT, PANEL_HEADER, SectionTitle } from "@/components/sre/incidents/incident-ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useIncidentPaging, useOnCallPeople, useOnCallSave, type Paging } from "@/hooks/use-on-call";
import { formatTimestamp } from "@/lib/date-utils";
import { NAV } from "@/lib/nav-areas";
import { useSession } from "@/utils/auth-client";

const SHOWN = 5;

/** "Paging Sam. Priya in 4 min". */
export function pagingText(paging: Paging, now: number, currentUserId?: string): string {
  if (paging.status === "stopped" && paging.pages[0]?.reason) return `Paging stopped. ${paging.pages[0].reason}`;
  if (paging.status === "exhausted") return "Every step was tried and nobody acknowledged.";
  if (paging.status !== "paging" || !paging.next) return "Paging has stopped.";
  if (paging.position === 0 && !paging.pagedNow) return "Nobody has been paged yet.";
  const { pagedNow, next } = paging;
  const you = pagedNow?.person?.id === currentUserId;
  const current = pagedNow?.quiet ? `${you ? "You were" : `${paged(pagedNow)} was`} told without an alarm.` : pagedNow ? `Paging ${you ? "you" : paged(pagedNow)}.` : "The last page did not go out.";
  const who = next.type === "admins" ? "Project admins" : (next.name ?? "Next step");
  return `${current} ${who} ${inMinutes(next.at, now)}.`;
}

/** "Sam was asked if they are still working on this. Without an answer, Priya is paged in 4 min." */
export function questionText(paging: Paging, now: number, currentUserId?: string): string {
  const { question, next } = paging;
  const you = question?.person.id === currentUserId;
  const who = you && next?.name === question?.person.name ? "you are" : `${next?.name ?? "the first step"} is`;
  return `${you ? "Still working on this?" : `${question?.person.name} was asked if they are still working on this.`} Without an answer, ${who} paged ${next ? inMinutes(next.at, now) : "again"}.`;
}

/** Who is being paged for this incident, who is next, and the pages so far. Nothing without the beta or before the first page. */
export function IncidentPagingCard({ incidentId, number, runId, open, needsSomeone, canUpdate }: {
  incidentId: string;
  number: number;
  /** Read together with the incident: paging refreshes on its own and may already be about a later outage. */
  runId?: string;
  open: boolean;
  /** Open and not acknowledged. The incident says so, not the run: the run ends up to 15 seconds later. */
  needsSomeone: boolean;
  canUpdate: boolean;
}) {
  const currentUserId = useSession().data?.user?.id;
  const { data } = useIncidentPaging(incidentId, { enabled: true, every: needsSomeone ? 10_000 : open ? 30_000 : false });
  const paging = data?.paging;
  const asked = open && !needsSomeone && paging?.question;
  const live = needsSomeone && paging?.status === "paging";
  const people = useOnCallPeople(Boolean(live && canUpdate));
  const { save, pending } = useOnCallSave();
  const now = useNow(15_000);
  const [all, setAll] = useState(false);
  if (!paging) return null;

  const path = `/api/sre/incidents/${incidentId}/paging`;
  // Oldest first, like the story it tells.
  const pages = [...paging.pages].reverse();
  const movingOn = Boolean(paging.next && Date.parse(paging.next.at) <= now);
  return (
    <Card className={PANEL_CARD} data-testid="incident-paging">
      <CardHeader className={PANEL_HEADER}>
        <SectionTitle
          as="h2"
          icon={NAV.onCall.icon}
          tone={NAV.onCall.tone}
          hint={live && canUpdate ? [
            "Acknowledge the incident to stop paging.",
            ...(paging.position > 0 ? ["Escalate now pages the next step without waiting.", "Pass to... pages one person and starts the wait again."] : ["Pass to... pages one person now. The first step is still paged when it is due."]),
          ] : undefined}
          action={live && canUpdate ? (
            <div className="flex flex-wrap gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild><Button type="button" size="sm" variant="outline" disabled={pending || movingOn}><UserRoundPlus className="h-4 w-4" />Pass to...</Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-72 overflow-y-auto">
                  {(people.data?.people ?? []).filter((person) => person.inProject).map((person) => (
                    <DropdownMenuItem key={person.id} onSelect={() => void save("POST", path, { action: "pass", userId: person.id }, { success: `Page passed to ${person.id === currentUserId ? "you" : person.name}`, incidentId })}>{personName(person, currentUserId)}{person.emailOnly && <span className="ml-auto pl-3 text-xs text-muted-foreground">Email only</span>}</DropdownMenuItem>
                  ))}
                  {!people.data && <DropdownMenuItem disabled>{people.error ? "People could not be loaded" : "Loading people..."}</DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>
              {paging.position > 0 && (
                <Button type="button" size="sm" variant="outline" disabled={pending || movingOn} onClick={() => void save("POST", path, { action: "escalate", position: paging.position }, { success: "Moving to the next step", incidentId })}>
                  {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ChevronsRight className="h-4 w-4" />}Escalate now
                </Button>
              )}
            </div>
          ) : asked && canUpdate && asked.person.id === currentUserId ? <AcknowledgeSreIncidentButton incident={{ id: incidentId, number, runId }} stillOnIt /> : undefined}
        >
          Paging
        </SectionTitle>
      </CardHeader>
      <CardContent className={`space-y-3 ${PANEL_CONTENT}`}>
        <p className="text-sm font-medium" role="status">{needsSomeone ? pagingText(paging, now, currentUserId) : asked ? questionText(paging, now, currentUserId) : "Paging has stopped."}</p>
        {needsSomeone && paging.others?.length ? (
          <div className="space-y-1.5 text-sm">
            <p className="text-muted-foreground">You were also paged for</p>
            <ul className="space-y-1">
              {paging.others.map((other) => (
                <li key={other.id}><Link href={`/incidents/${other.id}`} className="block truncate rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={other.title}>#{other.number} {other.title}</Link></li>
              ))}
            </ul>
            {canUpdate && <AcknowledgeAllButton incidents={[{ id: incidentId, number, runId }, ...paging.others]} />}
          </div>
        ) : null}
        {pages.length > 0 && (
          <ol className="space-y-1.5 text-sm">
            {(all ? pages : pages.slice(-SHOWN)).map((page) => (
              <li key={page.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span className="tabular-nums text-muted-foreground max-sm:basis-full">{formatTimestamp(page.sentAt ?? page.at)}</span>
                <span className="min-w-0 truncate font-medium">{paged(page, currentUserId)}</span>
                <span className="text-muted-foreground">{methodText(page)}</span>
                <PageStatus page={page} />
                {(page.kind === "question" || page.note) && <span className="text-muted-foreground">{page.kind === "question" ? "Still working on this?" : page.note}</span>}
              </li>
            ))}
          </ol>
        )}
        {pages.length > SHOWN && <Button type="button" variant="link" className="h-auto p-0 text-xs" aria-expanded={all} onClick={() => setAll((value) => !value)}>{all ? "Show fewer" : `Show all ${pages.length} pages`}</Button>}
      </CardContent>
    </Card>
  );
}
