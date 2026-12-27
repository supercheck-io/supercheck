"use client";

import type { ReactNode } from "react";
import { Eye, Plus, type LucideIcon } from "lucide-react";

import { InfoPopover } from "@/components/ui/info-popover";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";

type PageHelpEntry = {
  what: string;
  leadsTo: string;
  leadsToIcon: LucideIcon;
  doFirst: string;
  doFirstIcon: LucideIcon;
  docs: string;
};

export const PAGE_HELP = {
  monitors: {
    what: "A monitor checks a website, API or server on a timer.",
    leadsTo: "When it keeps failing, it opens an incident and alerts you.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Add the page your customers need most, such as checkout.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/monitor",
  },
  tests: {
    what: "A test is a script that uses your app the way a person or a program does.",
    leadsTo: "Put tests in a job to run them on a schedule, or use one in a monitor.",
    leadsToIcon: NAV.jobs.icon,
    doFirst: "Record or write one test for sign-in or checkout.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/automate/tests",
  },
  jobs: {
    what: "A job runs one or more tests together, for example every hour.",
    leadsTo: "Each time it runs, the result appears under Runs.",
    leadsToIcon: NAV.runs.icon,
    doFirst: "Create one test, then add it to a job.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/automate/jobs",
  },
  runs: {
    what: "A run is one time a job ran, with its report and logs.",
    leadsTo: "A failed run can alert you and open an incident.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Open the latest failed run to see which step broke.",
    doFirstIcon: Eye,
    docs: "https://supercheck.io/docs/app/automate/runs",
  },
  incidents: {
    what: "An incident is one place to see what broke and who has it.",
    leadsTo: "When it is fixed, resolve it and write down what you learned.",
    leadsToIcon: NAV.runs.icon,
    doFirst: "Open the most severe incident and acknowledge it.",
    doFirstIcon: Eye,
    docs: "https://supercheck.io/docs/app/investigate/incidents",
  },
  services: {
    what: "A service is a part of your product, such as checkout or search.",
    leadsTo: "Incidents show which service is affected and who owns it.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Add one service, then link its monitors and jobs.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/admin/ai-sre-setup#services",
  },
  onCall: {
    what: "On-call decides who is woken when something breaks.",
    leadsTo: "The policy says who is paged first, and who is next if nobody answers.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Start with a schedule, then add an escalation policy.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/investigate/on-call",
  },
  statusPages: {
    what: "A status page shows your users what is working right now.",
    leadsTo: "During an incident, you post updates there.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Create a page and add the monitors your users care about.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/communicate/status-pages",
  },
  variables: {
    what: "A variable is a value or secret kept outside your scripts.",
    leadsTo: "Tests and monitors read it when they run.",
    leadsToIcon: NAV.tests.icon,
    doFirst: "Add the address or login your tests need.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/automate/variables",
  },
} satisfies Record<string, PageHelpEntry>;

export type PageHelpPage = keyof typeof PAGE_HELP;

export function PageHelp({ page, children }: { page: PageHelpPage; children?: ReactNode }) {
  const entry = PAGE_HELP[page];
  const nav = NAV[page];
  const iconClassName = AREA_TEXT[nav.tone];
  return (
    <InfoPopover
      label={`About ${nav.title.toLowerCase()}`}
      title={`${nav.title}, in short`}
      items={[
        { icon: nav.icon, iconClassName, title: "What it is", description: entry.what },
        { icon: entry.leadsToIcon, iconClassName, title: "What it leads to", description: entry.leadsTo },
        { icon: entry.doFirstIcon, iconClassName, title: "Do this first", description: entry.doFirst },
      ]}
      learnMoreHref={entry.docs}
    >
      {children}
    </InfoPopover>
  );
}
