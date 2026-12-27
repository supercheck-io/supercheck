"use client";

import type { ReactNode } from "react";
import { Eye, Plus, Users, type LucideIcon } from "lucide-react";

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
  dashboard: {
    what: "Command Center shows what needs you right now in this project.",
    leadsTo: "Anything broken comes first, with who is on it and a link to the incident.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Read the top line. If something is down, acknowledge it.",
    doFirstIcon: Eye,
    docs: "https://supercheck.io/docs/app/communicate/dashboard",
  },
  copilot: {
    what: "Copilot answers questions about your monitors, runs and incidents.",
    leadsTo: "Answers link to the items they name. Nothing changes until you confirm it.",
    leadsToIcon: NAV.incidents.icon,
    doFirst: "Ask which monitors are down, and since when.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/investigate/copilot",
  },
  notifications: {
    what: "A channel is where Supercheck sends alerts, such as email or Slack.",
    leadsTo: "Delivery history shows what was sent. Status page subscribers are managed on each status page.",
    leadsToIcon: NAV.deliveryHistory.icon,
    doFirst: "Create one channel and send a test to it.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/communicate/alerts",
  },
  requirements: {
    what: "A requirement is something your product must do, linked to the tests that prove it.",
    leadsTo: "Each time those tests run, you see if it is covered, failing or missing a test.",
    leadsToIcon: NAV.runs.icon,
    doFirst: "Add one requirement and link a test to it.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/automate/requirements",
  },
  organization: {
    what: "Your organization holds your projects, people and settings.",
    leadsTo: "The role you give a person decides what they can see and change.",
    leadsToIcon: Users,
    doFirst: "Invite the people who should get alerts.",
    doFirstIcon: Plus,
    docs: "https://supercheck.io/docs/app/admin/organization",
  },
  superAdmin: {
    what: "Super Admin manages every user and organization on this server.",
    leadsTo: "Changes here affect everyone, not only your own organization.",
    leadsToIcon: NAV.organization.icon,
    doFirst: "Check the overview, then open Queues if runs are waiting.",
    doFirstIcon: Eye,
    docs: "https://supercheck.io/docs/app/deployment/super-admin",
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
