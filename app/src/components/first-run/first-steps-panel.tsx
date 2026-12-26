"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import type { FirstMonitor, FirstSteps } from "@/lib/first-run/types";
import { cn } from "@/lib/utils";
import { ExploreMore } from "./explore-more";
import { siteHost } from "./first-monitor";
import { HowItWorks } from "./how-it-works";
import { NextSteps } from "./next-steps";
import { stepProgress, useFirstSteps } from "./use-first-steps";

const STATUS: Record<string, { label: string; tone: TableBadgeTone }> = {
  up: { label: "Up", tone: "success" },
  down: { label: "Down", tone: "danger" },
  error: { label: "Down", tone: "danger" },
  paused: { label: "Paused", tone: "neutral" },
  maintenance: { label: "Maintenance", tone: "purple" },
};

function nextCheckText(at: string | null, now: number): string {
  if (!at) return "";
  const minutes = Math.round((new Date(at).getTime() - now) / 60_000);
  return minutes < 1 ? "Next check any moment now." : `Next check in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

function WatchedSite({ monitor }: { monitor: FirstMonitor }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);
  const status = STATUS[monitor.status] ?? { label: "Checking", tone: "info" as const };
  const failed = monitor.recent.filter((up) => !up).length;
  return (
    <section aria-labelledby="watched-site" className="space-y-3 rounded-xl border p-5" data-testid="watched-site">
      <div className="flex items-start justify-between gap-3">
        <h2 id="watched-site" className="min-w-0 break-words text-base font-semibold">
          <Link href={`/monitors/${monitor.id}`} className="hover:underline">
            {monitor.name}
          </Link>
        </h2>
        <TableBadge tone={status.tone}>{status.label}</TableBadge>
      </div>
      {monitor.recent.length > 0 ? (
        <div role="img" aria-label={`Last ${monitor.recent.length} checks: ${failed === 0 ? "all passed" : `${failed} failed`}`} className="flex h-7 gap-0.5">
          {monitor.recent.map((up, index) => (
            <span key={index} className={cn("max-w-2 flex-1 rounded-sm", up ? "bg-success" : "bg-failure")} />
          ))}
        </div>
      ) : null}
      <p className="text-sm text-muted-foreground">
        {monitor.status === "up" && monitor.responseTimeMs !== null ? `Answered in ${monitor.responseTimeMs} ms. ` : ""}
        {monitor.recent.length === 0 ? "The first check is running." : nextCheckText(monitor.nextCheckAt, now)}
      </p>
    </section>
  );
}

function NothingWatched({ canStart }: { canStart: boolean }) {
  return (
    <section aria-labelledby="nothing-watched" className="space-y-3 rounded-xl border p-5">
      <h2 id="nothing-watched" className="text-base font-semibold">
        No website is watched yet
      </h2>
      <p className="text-sm text-muted-foreground">Add an address, and see the first result in a few seconds.</p>
      <Button size="sm" variant="outline" asChild>
        <Link href={canStart ? "/setup" : "/monitors/create?type=website"}>Add a website</Link>
      </Button>
    </section>
  );
}

/** Opens the picture from the end of setup again. */
function PictureLink() {
  return (
    <section aria-labelledby="picture" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-5">
      <div>
        <h2 id="picture" className="text-sm font-semibold">
          How Supercheck works
        </h2>
        <p className="text-sm text-muted-foreground">Check, incident, page, fix, status page.</p>
      </div>
      <Dialog>
        <DialogTrigger asChild>
          <Button size="sm" variant="outline">
            See the picture
          </Button>
        </DialogTrigger>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>What happens when something breaks</DialogTitle>
            <DialogDescription>From the first failed check to telling your users.</DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <HowItWorks />
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** One line for the page title: what is watched and what is left. */
export function firstStepsSummary(steps: FirstSteps): string {
  const { done, total } = stepProgress(steps);
  if (done === total) return "Everything is set up.";
  const left = total - done;
  const words = ["", "One step makes", "Two steps make", "Three steps make", "Four steps make"];
  return `${steps.monitor ? `${siteHost(steps.monitor.target)} is being watched. ` : ""}${words[left]} it useful for your whole team.`;
}

/**
 * The steps to show for a project: undefined while they load, null when it has none or finished them before
 * this visit. Once shown they stay until the page is left, so the last tick is seen.
 */
export function useVisibleFirstSteps(projectId: string | null): FirstSteps | null | undefined {
  const { data, isLoading } = useFirstSteps(projectId);
  const [shownFor, setShownFor] = useState<string | null>(null);
  const progress = data?.visible ? stepProgress(data) : null;
  const open = progress !== null && progress.done < progress.total;
  if (open && shownFor !== projectId) setShownFor(projectId);
  if (isLoading) return undefined;
  return data && progress && (open || shownFor === projectId) ? data : null;
}

/** Next steps, the watched site, the picture and Explore more: everything a new project needs on its first page. */
export function FirstStepsPanel({ projectId, steps }: { projectId: string; steps: FirstSteps }) {
  return (
    <div className="space-y-4" data-testid="first-steps-panel">
      <div className="grid items-start gap-4 lg:grid-cols-[1.75fr_1fr]">
        <NextSteps key={projectId} projectId={projectId} steps={steps} />
        <div className="space-y-4">
          {steps.monitor ? <WatchedSite monitor={steps.monitor} /> : <NothingWatched canStart={steps.canStart} />}
          <PictureLink />
        </div>
      </div>
      <ExploreMore />
    </div>
  );
}
