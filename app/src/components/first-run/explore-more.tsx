"use client";

import Link from "next/link";
import { ChevronDown, HeartPulse, Terminal, type LucideIcon } from "lucide-react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { IconChip, type IconTone } from "@/components/ui/icon-chip";
import { NAV } from "@/lib/nav-areas";
import { TYPE_TONE } from "@/lib/type-tones";

const LINKS: Array<{ title: string; text: string; href: string; icon: LucideIcon; tone: IconTone }> = [
  { title: "Tests", text: "Check that sign-in or checkout really works", href: "/tests", icon: NAV.tests.icon, tone: NAV.tests.tone },
  { title: "Jobs", text: "Run tests on a schedule or from your build", href: "/jobs", icon: NAV.jobs.icon, tone: NAV.jobs.tone },
  { title: "Heartbeats", text: "Know when a backup or script did not run", href: "/monitors/create?type=heartbeat", icon: HeartPulse, tone: TYPE_TONE.monitor.heartbeat },
  { title: "Services", text: "Name the parts of your product", href: "/services", icon: NAV.services.icon, tone: NAV.services.tone },
  { title: "Requirements", text: "Track what your tests cover", href: "/requirements", icon: NAV.requirements.icon, tone: NAV.requirements.tone },
  { title: "Copilot", text: "Ask AI to look for the cause", href: "/copilot", icon: NAV.copilot.icon, tone: NAV.copilot.tone },
  { title: "Command line", text: "Set up from your code", href: "https://supercheck.io/docs/cli/installation", icon: Terminal, tone: TYPE_TONE.admin.cliToken },
];

/** What else Supercheck does. `folded`: one line to open, for a project that is past its first days. */
export function ExploreMore({ folded = false, canCreate = true }: { folded?: boolean; canCreate?: boolean }) {
  if (folded) {
    return (
      <Collapsible className="rounded-xl border" data-testid="explore-more">
        <h2>
          <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-xl px-5 py-4 text-left text-sm hover:bg-accent">
            <span className="min-w-0 flex-1">
              <span className="font-semibold">Explore more</span> <span className="text-muted-foreground max-sm:block">Tests, jobs, heartbeats, services and more</span>
            </span>
            <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
        </h2>
        <CollapsibleContent className="px-5 pb-4">
          <Links canCreate={canCreate} />
        </CollapsibleContent>
      </Collapsible>
    );
  }
  return (
    <section aria-labelledby="explore-more" className="rounded-xl border p-5" data-testid="explore-more">
      <h2 id="explore-more" className="mb-3 text-base font-semibold">
        Explore more
      </h2>
      <Links canCreate={canCreate} />
    </section>
  );
}

function Links({ canCreate }: { canCreate: boolean }) {
  return (
      <ul className="-mx-2 grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
        {LINKS.filter((link) => canCreate || !link.href.includes("/create")).map((link) => {
          const body = (
            <>
              <IconChip icon={link.icon} tone={link.tone} size="md" />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{link.title}</span>
                <span className="block text-sm text-muted-foreground">{link.text}</span>
              </span>
            </>
          );
          const className = "flex items-start gap-3 rounded-lg p-2 hover:bg-accent";
          return (
            <li key={link.title}>
              {link.href.startsWith("https:") ? (
                <a href={link.href} target="_blank" rel="noreferrer" className={className}>
                  {body}
                </a>
              ) : (
                <Link href={link.href} className={className}>
                  {body}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
  );
}
