import Link from "next/link";
import { HeartPulse, Terminal, type LucideIcon } from "lucide-react";

import { IconChip, type IconTone } from "@/components/ui/icon-chip";
import { NAV } from "@/lib/nav-areas";
import { TYPE_TONE } from "@/lib/type-tones";

const LINKS: Array<{ title: string; text: string; href: string; icon: LucideIcon; tone: IconTone }> = [
  { title: "Tests", text: "Check that sign-in or checkout really works", href: "/tests", icon: NAV.tests.icon, tone: NAV.tests.tone },
  { title: "Jobs", text: "Run tests on a schedule or from your build", href: "/jobs", icon: NAV.jobs.icon, tone: NAV.jobs.tone },
  { title: "Heartbeats", text: "Know when a backup or script did not run", href: "/monitors/create?type=heartbeat", icon: HeartPulse, tone: TYPE_TONE.monitor.heartbeat },
  { title: "Services", text: "Name the parts of your product", href: "/services", icon: NAV.services.icon, tone: NAV.services.tone },
  { title: "Requirements", text: "Track what your tests cover", href: "/requirements", icon: NAV.requirements.icon, tone: NAV.requirements.tone },
  { title: "AI SRE", text: "Ask AI to look for the cause", href: "/copilot", icon: NAV.copilot.icon, tone: NAV.copilot.tone },
  { title: "Command line", text: "Set up from your code", href: "https://supercheck.io/docs/cli/installation", icon: Terminal, tone: TYPE_TONE.admin.cliToken },
];

/** What else Supercheck does, for when the first site is watched. */
export function ExploreMore() {
  return (
    <section aria-labelledby="explore-more" className="rounded-xl border p-5" data-testid="explore-more">
      <h2 id="explore-more" className="mb-3 text-base font-semibold">
        Explore more
      </h2>
      <ul className="-mx-2 grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
        {LINKS.map((link) => {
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
    </section>
  );
}
