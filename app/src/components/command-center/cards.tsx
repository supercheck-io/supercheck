"use client";

import { useState } from "react";
import Link from "next/link";
import { CalendarClock, CircleCheck, CircleX, Megaphone, PhoneCall, PhoneOff, Siren, TriangleAlert, type LucideIcon } from "lucide-react";

import { monitorTypes } from "@/components/monitors/data";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { useProjectUptime } from "@/hooks/use-command-center";
import { clock, moment } from "@/lib/command-center/format";
import type { CommandCenter, HealthState, MonitorState, OnCallNow } from "@/lib/command-center/types";
import { formatUptime } from "@/lib/format-uptime";
import { INCIDENT_DISPLAY_STATUSES } from "@/lib/sre/incident-status-display";
import { cn } from "@/lib/utils";

const CARD = "space-y-3 rounded-xl border p-5";
type Data<K extends keyof CommandCenter> = Extract<CommandCenter[K], { data: unknown }>["data"];

function Card({ id, title, note, children }: { id: string; title: string; note?: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} data-testid={id} className={CARD}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id={id} className="text-base font-semibold">{title}</h2>
        {note && <p className="text-sm text-muted-foreground tabular-nums">{note}</p>}
      </div>
      {children}
    </section>
  );
}

/** Icon and words on the left, a badge or button on the right, or below the words where those would get too narrow. */
function Row({ icon: Icon, iconClass, href, title, note, children }: { icon?: LucideIcon; iconClass?: string; href?: string; title: string; note?: string; children?: React.ReactNode }) {
  return (
    <li className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
      {Icon && <Icon aria-hidden="true" className={cn("h-4 w-4 shrink-0", iconClass ?? "text-muted-foreground")} />}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-36 text-sm">
          <p className="font-medium [overflow-wrap:anywhere]">{href ? <Link href={href} className="hover:underline">{title}</Link> : title}</p>
          {note && <p className="text-muted-foreground [overflow-wrap:anywhere]">{note}</p>}
        </div>
        {children && <div className="shrink-0">{children}</div>}
      </div>
    </li>
  );
}
const List = ({ children }: { children: React.ReactNode }) => <ul className="divide-y">{children}</ul>;
const More = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <p className="text-sm"><Link href={href} className="font-medium hover:underline">{children}</Link></p>
);

/** One part did not load. The others still show. */
export function FailedCard({ id, title, note, retry }: { id: string; title: string; note?: string; retry: () => void }) {
  return (
    <section aria-labelledby={id} data-testid={id} className={CARD}>
      <List>
        <li className="flex items-center gap-3 text-sm">
          <TriangleAlert aria-hidden="true" className="h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <h2 id={id} className="font-medium">{title}</h2>
            {note && <p className="text-muted-foreground">{note}</p>}
          </div>
          <Button size="sm" variant="outline" onClick={retry}>Try again</Button>
        </li>
      </List>
    </section>
  );
}

/** Rows a card shows before it folds or links on. */
const SHOWN = 5;

export function AlsoOpenCard({ alsoOpen, userId, now }: { alsoOpen: CommandCenter["alsoOpen"]; userId: string; now: number }) {
  const [all, setAll] = useState(false);
  const total = alsoOpen.incidents.length + alsoOpen.monitors.length + alsoOpen.jobs.length;
  // One row more takes no more room than the button would.
  const folds = total > SHOWN + 1;
  const limit = folds && !all ? SHOWN : total;
  const incidents = alsoOpen.incidents.slice(0, limit);
  const monitors = alsoOpen.monitors.slice(0, limit - incidents.length);
  const jobs = alsoOpen.jobs.slice(0, limit - incidents.length - monitors.length);
  return (
    <Card id="also-open" title="Also open">
      <List>
        {incidents.map((incident) => {
          const status = INCIDENT_DISPLAY_STATUSES.find((entry) => entry.value === incident.displayStatus);
          const who = !incident.assignee ? "Nobody has it" : incident.assignee.id === userId ? "You have it" : `${incident.assignee.name} has it`;
          return (
            <Row key={incident.id} icon={Siren} iconClass="text-failure" href={`/incidents/${incident.id}`} title={incident.title}
              note={`${incident.severity.toUpperCase()}. ${who}, open for ${moment({ at: incident.openedAt, as: "for" }, now)}`}>
              {status && <TableBadge tone={status.tone}>{status.label}</TableBadge>}
            </Row>
          );
        })}
        {monitors.map((monitor) => (
          <Row key={monitor.id} icon={CircleX} iconClass="text-failure" href={`/monitors/${monitor.id}`} title={`${monitor.name} is down`}
            note={[monitor.since && `For ${moment({ at: monitor.since, as: "for" }, now)}`, alsoOpen.incidentsKnown && "No incident is open for it"].filter(Boolean).join(". ")}>
            <TableBadge tone="danger">Down</TableBadge>
          </Row>
        ))}
        {jobs.map((job) => (
          <Row key={job.jobId} icon={CalendarClock} iconClass="text-warning" title={`${job.jobName} failed`} note={`Last run, ${moment({ at: job.at, as: "ago" }, now)}`}>
            <Button size="sm" variant="outline" asChild><Link href={`/runs/${job.runId}`}>Open run<span className="sr-only"> of {job.jobName}</span></Link></Button>
          </Row>
        ))}
        {alsoOpen.jobsFailed && <Row icon={TriangleAlert} iconClass="text-warning" title="Failed jobs could not be loaded" note="We keep trying." />}
      </List>
      {folds && <Button size="sm" variant="outline" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${total}`}</Button>}
      {alsoOpen.more && <More href="/incidents">All open incidents</More>}
      {alsoOpen.moreJobs && <More href="/jobs">All jobs</More>}
    </Card>
  );
}

const HEALTH: Record<HealthState, [string, TableBadgeTone]> = {
  healthy: ["Healthy", "success"], failing: ["Failing", "danger"], degraded: ["Degraded", "warning"], watching: ["Watching", "cyan"], planned: ["Planned", "purple"], unchecked: ["Not checked", "neutral"],
};
const MONITOR: Record<MonitorState, [string, TableBadgeTone]> = {
  up: ["Up", "success"], down: ["Down", "danger"], planned: ["Planned", "purple"], pending: ["Waiting", "info"], paused: ["Paused", "neutral"], unchecked: ["Not checked", "neutral"],
};
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

function watchNote({ counts, stopped, lastCheckAt }: Data<"monitors">, now: number): string {
  if (stopped) return lastCheckAt ? `Last check ${clock(lastCheckAt, now)}` : "No check yet";
  const rest = [counts.down && `${counts.down} down`, counts.planned && `${counts.planned} planned`, counts.pending && `${counts.pending} waiting`, counts.paused && `${counts.paused} paused`].filter(Boolean);
  return rest.length ? [`${counts.up} up`, ...rest].join(", ") : `${plural(counts.up, "monitor")} up`;
}

/** A day under this shows in the warning colour. */
const GOOD_DAY = 99;
const dayName = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { day: "numeric", month: "short", timeZone: "UTC" });

function UptimeBars() {
  const { data, isError, isLoading } = useProjectUptime(true);
  if (isLoading) return <Skeleton className="h-14 w-full" />;
  if (isError) return <p className="text-sm text-muted-foreground">The uptime of the last 30 days could not be loaded.</p>;
  if (!data || data.percent === null) return null;
  const worst = data.days.filter((day) => day.percent !== null).sort((a, b) => a.percent! - b.percent!)[0]!;
  return (
    <div className="space-y-1.5" data-testid="uptime">
      <div role="img" aria-label={`One bar for each of the last 30 days. Lowest: ${formatUptime(worst.percent!)} on ${dayName(worst.date)}`} className="flex h-8 gap-0.5">
        {data.days.map((day) => (
          <span key={day.date} title={`${dayName(day.date)}: ${day.percent === null ? "no checks" : formatUptime(day.percent)}`}
            className={cn("flex-1 rounded-sm", day.percent === null ? "bg-muted" : day.percent >= GOOD_DAY ? "bg-success" : "bg-warning")} />
        ))}
      </div>
      <p className="text-sm text-muted-foreground tabular-nums">Up {formatUptime(data.percent)} of the last 30 days</p>
    </div>
  );
}

export function WatchCard({ monitors, services, now }: { monitors: Data<"monitors"> | null; services: Data<"services"> | null; now: number }) {
  const total = monitors ? Object.values(monitors.counts).reduce((sum, count) => sum + count, 0) : 0;
  return (
    <Card id="what-we-watch" title="What we watch" note={monitors ? watchNote(monitors, now) : undefined}>
      {monitors && <UptimeBars />}
      <List>
        {services?.total
          ? services.list.slice(0, SHOWN).map((service) => (
              <Row key={service.id} href={`/services/${service.id}`} title={service.name} note={plural(service.monitors, "monitor")}>
                <TableBadge tone={HEALTH[service.state][1]}>{HEALTH[service.state][0]}</TableBadge>
              </Row>
            ))
          : monitors?.list.slice(0, SHOWN).map((monitor) => (
              <Row key={monitor.id} href={`/monitors/${monitor.id}`} title={monitor.name} note={monitorTypes.find((type) => type.value === monitor.type)?.label}>
                <TableBadge tone={MONITOR[monitor.state][1]}>{MONITOR[monitor.state][0]}</TableBadge>
              </Row>
            ))}
      </List>
      {services?.total
        ? services.total > SHOWN && <More href="/services">All {services.total} services</More>
        : monitors && total > SHOWN && <More href="/monitors">All {total} monitors</More>}
    </Card>
  );
}

export function OnCallCard({ onCall, userId, now }: { onCall: OnCallNow; userId: string; now: number }) {
  const name = (person: { id: string; name: string }) => (person.id === userId ? "You" : person.name);
  if (onCall.kind === "off") {
    return (
      <Card id="on-call" title="Alerts go to">
        {onCall.channels.length ? <List>{onCall.channels.map((channel) => <Row key={channel} icon={Megaphone} title={channel} />)}</List> : <p className="text-sm text-muted-foreground">No channel is set up, so nobody hears of an alert.</p>}
      </Card>
    );
  }
  return (
    <Card id="on-call" title="On call now">
      <List>
        {onCall.kind === "none" && (
          <Row icon={PhoneOff} title="Nobody is on call" note="Incidents send alerts, but wake nobody.">
            {onCall.canSetUp && <Button size="sm" variant="outline" asChild><Link href="/on-call">Set up on-call</Link></Button>}
          </Row>
        )}
        {onCall.kind === "direct" && !onCall.names.length && <Row icon={PhoneOff} title="No person is paged" note="The escalation policy only sends to channels." />}
        {onCall.kind === "turns" && onCall.turns.map((turn) => {
          const then = turn.next ? `, then ${name(turn.next) === "You" ? "you" : turn.next.name}` : "";
          return (
            <Row key={turn.scheduleId} icon={turn.now ? PhoneCall : PhoneOff} iconClass={turn.now ? undefined : "text-warning"} href={`/on-call/schedules/${turn.scheduleId}`}
              title={turn.now ? name(turn.now) : "Nobody"}
              note={`${onCall.turns.length > 1 ? `${turn.schedule}. ` : ""}${turn.until ? `Until ${clock(turn.until, now)}${then}` : turn.now ? "No other turn is planned" : "No turn is planned"}`} />
          );
        })}
        {(onCall.kind === "direct" ? onCall.names : onCall.kind === "turns" ? onCall.direct : []).map((person) => <Row key={person} icon={PhoneCall} title={person} note="Paged without a schedule" />)}
      </List>
    </Card>
  );
}

export function StatusPagesCard({ pages }: { pages: Data<"statusPages"> }) {
  return (
    <Card id="status-page" title={pages.length === 1 ? "Your status page" : "Your status pages"}>
      <List>
        {pages.map((page) => (
          <Row key={page.id} icon={Megaphone} title={page.problem === "no_update" ? "Your users have not been told" : "An update is still open"}
            note={page.problem === "no_update" ? `No update is posted on ${page.name}.` : `It works again, but ${page.name} still shows a problem.`}>
            <Button size="sm" variant="outline" asChild>
              <Link href={`/status-pages/${page.id}?tab=incidents`}>{!page.canPost ? "Open" : page.problem === "no_update" ? "Post an update" : "Close it"}<span className="sr-only"> on {page.name}</span></Link>
            </Button>
          </Row>
        ))}
      </List>
    </Card>
  );
}

export function FixedCard({ fixed, now }: { fixed: Data<"fixed">; now: number }) {
  return (
    <Card id="recently-fixed" title="Recently fixed">
      <List>
        {fixed.map((incident) => (
          <Row key={incident.id} icon={CircleCheck} iconClass="text-success" href={`/incidents/${incident.id}`} title={incident.title}
            note={`${clock(incident.resolvedAt, now)}, after ${moment({ at: incident.openedAt, as: "for" }, Date.parse(incident.resolvedAt))}`} />
        ))}
      </List>
    </Card>
  );
}
