"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Info, PauseCircle } from "lucide-react";
import { useAccessPaused } from "@/components/subscription-guard";
import catalog from "@/lib/billing/plan-catalog.json";

/** The lists and create forms where a customer would otherwise only meet the server's refusal at the last click. */
const NOTICE_ROUTES = /^\/(setup|monitors|status-pages|jobs|tests)(\/create(\/.*)?)?\/?$/;

const { maxMonitors, minCheckIntervalMinutes, maxStatusPages } = catalog.free.limits;
const FREE_MONITORS = `Turn on up to ${maxMonitors} uptime monitors, checked every ${minCheckIntervalMinutes} minutes. The rest stay paused.`;
const FREE_TEXT: Record<string, string> = {
  setup: FREE_MONITORS,
  monitors: FREE_MONITORS,
  "status-pages": `${maxStatusPages} status page can be published, on its Supercheck address.`,
  jobs: "Your jobs are kept, but they do not run.",
  tests: "Your tests are kept, but they do not run.",
};

/**
 * Says what the Free plan runs, or that billing could not be confirmed, and who can change it.
 * Only an organization owner can subscribe, so everyone else is pointed to one.
 */
export function AccessPausedNotice({ isOwner }: { isOwner: boolean }) {
  const paused = useAccessPaused();
  const area = NOTICE_ROUTES.exec(usePathname())?.[1];
  if (!paused || !area) return null;
  const billing = paused === "billing";

  return (
    <div
      role="status"
      className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm text-foreground ${billing ? "bg-warning/10" : "bg-muted/50"}`}
    >
      <span className="flex items-start gap-2">
        {billing
          ? <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          : <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
        <span>
          <strong className="font-medium">{billing ? "We could not confirm your subscription." : "You are on the Free plan."}</strong>{" "}
          {billing ? "Creating and running are off until your billing setup is fixed." : FREE_TEXT[area]}
        </span>
      </span>
      {isOwner ? (
        <Link href="/subscribe" className="inline-flex min-h-6 items-center font-medium underline underline-offset-4">
          {billing ? "Review billing" : "Upgrade"}
        </Link>
      ) : (
        <span className="font-medium">Ask an organization owner to {billing ? "review billing" : "upgrade"}.</span>
      )}
    </div>
  );
}
