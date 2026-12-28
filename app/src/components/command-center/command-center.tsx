"use client";

import { Suspense, use, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BellRing } from "lucide-react";

import { ExploreMore } from "@/components/first-run/explore-more";
import { siteHost } from "@/components/first-run/first-monitor";
import { FirstStepsPanel, useVisibleFirstSteps } from "@/components/first-run/first-steps-panel";
import { NextSteps } from "@/components/first-run/next-steps";
import { stepProgress } from "@/components/first-run/use-first-steps";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { useNow } from "@/components/sre/incidents/incident-age";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { getCommandCenterQueryKey, useCommandCenter, type CommandCenterSeed } from "@/hooks/use-command-center";
import { useProjectContext } from "@/hooks/use-project-context";
import { clock as clockText, sentence } from "@/lib/command-center/format";
import { NOT_LIVE_AFTER_MS, notLiveLine, updatingLine, withFirstSteps, type TopLine } from "@/lib/command-center/top-line";
import type { CommandCenter as Data } from "@/lib/command-center/types";
import { NAV } from "@/lib/nav-areas";
import { checkRolePermissionsClient } from "@/lib/rbac/permissions-client";
import { cn } from "@/lib/utils";
import { AlsoOpenCard, FailedCard, FixedCard, OnCallCard, StatusPagesCard, WatchCard } from "./cards";
import { TopLineBanner } from "./top-line-banner";

const BREADCRUMBS = [
  { label: "Home", href: "/" },
  { label: NAV.dashboard.title, isCurrentPage: true },
];

function Frame({ project, status, children }: { project?: string; status?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <PageBreadcrumbs items={BREADCRUMBS} />
      <Card className="m-4 shadow-sm">
        <CardContent className="space-y-4 p-6">
          <PageHeader title={NAV.dashboard.title} titleAdornment={<PageHelp page="dashboard" />} description={project ? `What needs you in ${project} right now` : "What needs you right now"} icon={NAV.dashboard.icon} tone={NAV.dashboard.tone} actions={status} />
          {children}
        </CardContent>
      </Card>
    </div>
  );
}

/** Holds no data hooks, so a Suspense fallback never starts a request. */
function Loading() {
  return (
    <Frame>
      <div role="status" className="space-y-4">
        <span className="sr-only">Loading</span>
        <Skeleton className="h-28 w-full rounded-xl" />
        <div className="grid gap-4 lg:grid-cols-[1.75fr_1fr]">
          <Skeleton className="h-64 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </div>
      </div>
    </Frame>
  );
}

/** "Updated 12 seconds ago". Its own component, so that only this line is drawn every second. */
function Updated({ at }: { at: number }) {
  const seconds = Math.max(0, Math.round((useNow(1_000) - at) / 1_000));
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
      <span aria-hidden="true" className="h-2 w-2 rounded-full bg-success" />
      Updated {seconds < 60 ? `${seconds} ${seconds === 1 ? "second" : "seconds"} ago` : "a minute ago"}
    </p>
  );
}

/** Reads the top line out when the news changes, once: not on every refresh, and not when only the time in it moves on. */
function Announcer({ line, now }: { line: TopLine; now: number }) {
  const [said, setSaid] = useState({ key: line.key, text: "" });
  if (line.key !== said.key && line.key !== "updating") setSaid({ key: line.key, text: `${sentence(line.state, now)}. ${sentence(line.title, now)}. ${sentence(line.text, now)}` });
  return <p role="status" className="sr-only">{said.text}</p>;
}

/** What waits for this person in other projects. Always above this project's own line. */
function Elsewhere({ incidents }: { incidents: Array<{ id: string; title: string; sent: boolean; project: { id: string; name: string } }> }) {
  const { switchProject } = useProjectContext();
  const [opening, setOpening] = useState<string | null>(null);
  return (
    <ul aria-label="Waiting for you in other projects" className="divide-y divide-failure/20 rounded-xl border border-failure/30 bg-failure/10 px-5">
      {incidents.map((incident) => (
        <li key={incident.id} className="flex items-center gap-3 py-3 text-sm">
          <BellRing aria-hidden="true" className="h-4 w-4 shrink-0 text-failure" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">You {incident.sent ? "were" : "are being"} paged in {incident.project.name}</p>
            <p className="text-muted-foreground [overflow-wrap:anywhere]">{incident.title}. Nobody has acknowledged it yet.</p>
          </div>
          <Button size="sm" variant="outline" disabled={opening !== null} aria-label={`Open ${incident.title}`}
            onClick={async () => { setOpening(incident.id); if (!(await switchProject(incident.project.id, `/incidents/${incident.id}`))) setOpening(null); }}>
            Open
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The home page. The server starts reading and hands over the pending promise, so the page streams at once and the
 * data arrives with it. A null seed (no access, or the read failed) falls back to the browser's own request.
 */
export function CommandCenter({ seed }: { seed: Promise<CommandCenterSeed | null> }) {
  const queryClient = useQueryClient();
  const projectId = useProjectContext().currentProject?.id ?? null;
  // Decided once per visit: with a recent answer at hand (a hover, an earlier visit) there is nothing to wait for.
  const [warm] = useState(() => {
    const cached = queryClient.getQueryState(getCommandCenterQueryKey(projectId));
    return cached?.data !== undefined && Date.now() - cached.dataUpdatedAt < NOT_LIVE_AFTER_MS;
  });
  if (warm) return <View seed={null} />;
  return (
    <Suspense fallback={<Loading />}>
      <Seeded seed={seed} />
    </Suspense>
  );
}

const Seeded = ({ seed }: { seed: Promise<CommandCenterSeed | null> }) => <View seed={use(seed)} />;

const never = () => () => {};

function View({ seed }: { seed: CommandCenterSeed | null }) {
  // Times are in the reader's zone, which the server does not know.
  const mounted = useSyncExternalStore(never, () => true, () => false);
  const { currentProject, projectId } = useProjectContext();
  const query = useCommandCenter(seed);
  const steps = useVisibleFirstSteps(projectId);
  const tick = useNow(10_000);
  const { data } = query;
  const retry = { busy: query.isFetching, run: () => void query.refetch() };

  // A first read that failed once stays "could not be loaded" while it is tried again.
  if (!mounted || (!data && !query.errorUpdateCount && query.fetchStatus !== "paused")) return <Loading />;
  if (!data) {
    return <Frame project={currentProject?.name}><TopLineBanner line={notLiveLine(null)} now={tick} userId={null} retry={retry} /></Frame>;
  }
  const total = data.monitors && data.monitors !== "failed" ? Object.values(data.monitors.data.counts).reduce((sum, count) => sum + count, 0) : 0;
  const services = data.services && data.services !== "failed" ? data.services.data.total : 0;
  const { alsoOpen } = data;
  const quiet = !data.broken && ["clear", "nothing_watched", "pending"].includes(data.line.kind) && !alsoOpen.jobs.length && !alsoOpen.jobsFailed
    && ![data.monitors, data.services, data.onCall, data.statusPages, data.fixed, data.elsewhere].includes("failed");
  const pageProblem = data.statusPages && data.statusPages !== "failed" && data.statusPages.data.length > 0;
  // One site at most and nothing to report: the first days. The steps then take the place of the cards.
  const small = quiet && !pageProblem && total <= 1 && services === 0;
  if (small && steps === undefined) return <Loading />;

  const age = Math.max(0, tick - query.dataUpdatedAt);
  // The server's clock moved on by the age of its answer, so a wrong clock on this computer does no harm.
  const now = Date.parse(data.at) + age;
  const old = age > NOT_LIVE_AFTER_MS;
  const lost = old && (query.isError || query.fetchStatus === "paused");
  const progress = steps ? { ...stepProgress(steps), site: steps.monitor?.status === "up" ? siteHost(steps.monitor.target) : null } : null;
  const line = lost ? notLiveLine(data.at) : old ? updatingLine(data.at) : progress ? withFirstSteps(data.line, progress) : data.line;
  const canCreate = Boolean(currentProject && checkRolePermissionsClient(currentProject.userRole, { monitor: ["create"] }));

  return (
    <Frame
      project={data.project.name}
      status={old ? <p className="text-sm text-muted-foreground tabular-nums">Last updated {clockText(data.at, now)}</p> : <Updated at={query.dataUpdatedAt} />}
    >
      <Announcer line={line} now={now} />
      {data.elsewhere && data.elsewhere !== "failed" && data.elsewhere.data.length > 0 && <Elsewhere incidents={data.elsewhere.data} />}
      <TopLineBanner line={line} now={now} userId={data.userId} setupHref={steps?.canStart ? "/setup" : undefined} retry={lost ? retry : undefined} />
      <div className={cn("space-y-4", old && "opacity-60 grayscale")}>
        <Parts data={data} now={now} retry={retry.run} steps={progress && progress.done < progress.total ? steps! : null} progress={progress} small={small} projectId={projectId!} canCreate={canCreate} />
      </div>
    </Frame>
  );
}

function Parts({ data, now, retry, steps, progress, small, projectId, canCreate }: {
  data: Data; now: number; retry: () => void; steps: NonNullable<ReturnType<typeof useVisibleFirstSteps>> | null; progress: { done: number; total: number } | null;
  small: boolean; projectId: string; canCreate: boolean;
}) {
  // Setup waits while something is broken.
  if (steps && small) return <FirstStepsPanel projectId={projectId} steps={steps} />;

  const { alsoOpen, monitors, services, onCall, statusPages, fixed } = data;
  const has = <T,>(part: { data: T } | "failed" | null): T | null => (part && part !== "failed" ? part.data : null);
  const watching = has(monitors);
  const watched = watching ? Object.values(watching.counts).some(Boolean) : false;

  const also = (alsoOpen.incidents.length > 0 || alsoOpen.monitors.length > 0 || alsoOpen.jobs.length > 0 || alsoOpen.jobsFailed) &&
    <div key="also" className="max-lg:order-1"><AlsoOpenCard alsoOpen={alsoOpen} userId={data.userId} now={now} /></div>;
  const watch = monitors === "failed" || services === "failed"
      ? <div key="watch" className="max-lg:order-4"><FailedCard id="what-we-watch" title={monitors === "failed" ? "Monitors could not be loaded" : "Services could not be loaded"} retry={retry} /></div>
      : (watched || Boolean(has(services)?.total)) && <div key="watch" className="max-lg:order-4"><WatchCard monitors={watching} services={has(services)} now={now} /></div>;
  const recent = fixed === "failed"
    ? <div key="fixed" className="max-lg:order-5"><FailedCard id="recently-fixed" title="Fixed incidents could not be loaded" retry={retry} /></div>
    : Boolean(fixed?.data.length) && <div key="fixed" className="max-lg:order-5"><FixedCard fixed={fixed!.data} now={now} /></div>;
  // Phones show one column in the order of `order-*`; from lg on two columns of about the same height stand side by side.
  const left = (also ? [also, recent] : [watch]).filter(Boolean);
  const right = [
    statusPages === "failed"
      ? <div key="status" className="max-lg:order-2"><FailedCard id="status-page" title="Status pages could not be loaded" retry={retry} /></div>
      : Boolean(has(statusPages)?.length) && <div key="status" className="max-lg:order-2"><StatusPagesCard pages={has(statusPages)!} /></div>,
    onCall === "failed" || data.elsewhere === "failed"
      ? <div key="call" className="max-lg:order-3"><FailedCard id="on-call" title="On-call could not be loaded" note="Someone may be waiting for you." retry={retry} /></div>
      : onCall && <div key="call" className="max-lg:order-3"><OnCallCard onCall={onCall.data} userId={data.userId} now={now} /></div>,
    also ? watch : recent,
  ].filter(Boolean);

  return (
    <>
      {steps && progress && (data.broken
        ? <p className="rounded-xl border px-5 py-4 text-sm" data-testid="folded-steps"><span className="font-semibold">Next steps</span> <span className="text-muted-foreground">{progress.done} of {progress.total} done. They come back when this is fixed.</span></p>
        : <NextSteps key={projectId} projectId={projectId} steps={steps} />)}
      <div className={cn("grid items-start gap-4", left.length > 0 && right.length > 0 && "lg:grid-cols-[1.75fr_1fr]")}>
        {left.length > 0 && <div className="grid min-w-0 gap-4 max-lg:contents">{left}</div>}
        {right.length > 0 && <div className="grid min-w-0 gap-4 max-lg:contents">{right}</div>}
      </div>
      <ExploreMore folded canCreate={canCreate} />
    </>
  );
}
