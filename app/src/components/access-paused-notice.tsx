"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { PauseCircle } from "lucide-react";
import { useAccessPaused } from "@/components/subscription-guard";
import { trialValues } from "@/lib/billing/trial-copy";

/** The lists and create forms where a customer would otherwise only meet the server's refusal at the last click. */
const NOTICE_ROUTES = /^\/(monitors|status-pages|jobs)(\/create(\/.*)?)?\/?$/;

/**
 * Says why nothing runs once the free trial (or a later subscription) has ended, and who can fix it.
 * Only an organization owner can subscribe, so everyone else is pointed to one.
 */
export function AccessPausedNotice({ isOwner, hasSubscribed }: { isOwner: boolean; hasSubscribed: boolean }) {
  const paused = useAccessPaused();
  const pathname = usePathname();
  if (!paused || !NOTICE_ROUTES.test(pathname)) return null;

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border-b bg-warning/10 px-4 py-2 text-sm text-foreground"
    >
      <span className="flex items-start gap-2">
        <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span>
          <strong className="font-medium">
            {hasSubscribed ? "Your subscription ended." : "Your trial ended."}
          </strong>{" "}
          Checks and alerts are paused. Your monitors are kept.
          {!hasSubscribed &&
            ` Check details are kept for ${trialValues().dataRetentionDays} days, outage records for longer.`}
        </span>
      </span>
      {isOwner ? (
        <Link href="/subscribe" className="inline-flex min-h-6 items-center font-medium underline underline-offset-4">
          Choose a plan
        </Link>
      ) : (
        <span className="font-medium">Ask an organization owner to choose a plan.</span>
      )}
    </div>
  );
}
