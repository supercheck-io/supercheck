// "Supercheck vs X" pages under /compare. Prices and the shared capability rows come
// from pricing-data.ts so the pricing page and these pages cannot drift. Every vendor
// claim written here was read from the vendor's own page in the month its COMPETITORS
// entry carries; re-verify before editing a row (see the marketing skill). Supercheck
// claims follow the constraints in the products.ts header: Cloud is waitlist-only and
// its browser, Playwright and k6 execution runs in Europe.
import catalog from "../../../app/src/lib/billing/plan-catalog.json";
import type { ComponentType } from "react";
import { GitBranch, Globe, Layers, ListChecks, MousePointerClick, Server, Sparkles, Tally4, Target, Timer } from "lucide-react";
import { K6Mark } from "../components/landing/tool-logos";
import type { Area } from "../components/landing/ui";
import { CAPABILITY_ROWS, MIN_SYNTHETIC_INTERVAL_MINUTES, type Competitor } from "./pricing-data";

type VendorKey = Exclude<Competitor["id"], "browserstack">;

export interface Comparison {
  slug: string;
  vendorKey: VendorKey;
  name: string;
  metaTitle: string;
  metaDescription: string;
  title: string;
  intro: string;
  sourceUrl: string;
  /** One line for comparison cards. */
  tagline: string;
  /** Three short facts for the hero card; each restates a row on the same page. */
  glance: { label: string; supercheck: string; vendor: string }[];
  /** Rows shown before the shared capability rows, for facts read from this vendor's pages. */
  rows: { name: string; supercheck: string; vendor: string }[];
  chooseSupercheck: string[];
  chooseVendor: string[];
  faq: { question: string; answer: string }[];
}

const SELF_HOST = {
  name: "Open source and self-hosting",
  supercheck: "Server is AGPL-3.0; CLI and recorder are Apache-2.0. Self-host free on your own Linux server",
};

const INTERVALS = `${catalog.plus.limits.minCheckIntervalMinutes} minute for HTTP, website, ping and port monitors on paid plans; ${MIN_SYNTHETIC_INTERVAL_MINUTES} minutes for browser monitors`;

// Glance-card form of INTERVALS.
const SHORTEST = `${catalog.plus.limits.minCheckIntervalMinutes} min on paid plans; ${MIN_SYNTHETIC_INTERVAL_MINUTES} min for browser`;

const CLOUD_REGION = {
  name: "Where browser checks run",
  supercheck: "Cloud: Europe. Self-hosted: on the workers you run, in any location",
};

const sharedFaq = (name: string) => [
  {
    question: "Is Supercheck open source?",
    answer:
      "Yes. The app, worker and docs are AGPL-3.0-only, and the CLI and recorder are Apache-2.0. You can self-host it on a Linux server at no license cost, or use Supercheck Cloud when it opens.",
  },
  {
    question: "Does Supercheck have a free plan?",
    answer: `Self-hosting is free. Supercheck Cloud has no free plan at launch: it starts with a ${catalog.trial.durationDays}-day trial with no card required, then the Plus or Pro plan. You can also explore the live demo with sample data.`,
  },
  {
    question: `Can I bring my Playwright tests from ${name}?`,
    answer:
      "Supercheck browser tests are standard Playwright Test scripts that import from @playwright/test. Tests written against plain Playwright usually need only their URLs and credentials moved into project variables and secrets. Code that depends on another vendor's own helpers or runtime needs to be rewritten.",
  },
];

export const comparisons: Comparison[] = [
  {
    slug: "checkly",
    vendorKey: "checkly",
    name: "Checkly",
    metaTitle: "Supercheck vs Checkly",
    metaDescription:
      "Open-source Supercheck and Checkly compared: Playwright monitoring, k6 load testing, status pages, AI investigation, check locations and pricing.",
    title: "Supercheck vs Checkly: an open-source alternative for Playwright monitoring",
    intro:
      "Both run Playwright checks on a schedule and manage them as code. Checkly is a hosted service with a large location network. Supercheck is open source, can run on your own servers, and adds k6 load testing, requirements coverage and status pages in the same plan.",
    sourceUrl: "https://www.checklyhq.com/pricing/",
    tagline: "Playwright monitoring, check locations and pricing",
    glance: [
      { label: "Self-hosting", supercheck: "Free, open source", vendor: "Not listed" },
      { label: "Shortest check", supercheck: SHORTEST, vendor: "30 seconds on Team" },
      { label: "k6 load testing", supercheck: "In every plan", vendor: "Not listed" },
    ],
    rows: [
      { ...SELF_HOST, vendor: "No self-hosted edition listed. The Checkly CLI is Apache-2.0" },
      { ...CLOUD_REGION, vendor: "6 locations on Hobby and Starter, 21 on Team" },
      {
        name: "Shortest check interval",
        supercheck: INTERVALS,
        vendor: "2 minutes on Hobby, 1 minute on Starter, 30 seconds on Team",
      },
    ],
    chooseSupercheck: [
      "You want to self-host, or need the source code under an open-source license",
      "You want k6 load tests, status pages and AI investigations in one plan instead of separate modules",
      "You trace tests back to requirements, or record tests with a browser extension",
      "You want the same Playwright tests to run as CI jobs, scheduled jobs and monitors",
    ],
    chooseVendor: [
      "You need browser checks from many regions today (21 locations on Team)",
      "You need checks every 30 seconds",
      "A free plan with 1,000 browser runs a month covers your needs",
    ],
    faq: [
      ...sharedFaq("Checkly"),
      {
        question: "How does pricing differ?",
        answer:
          "Checkly bills browser checks per run, and Playwright Check Suites one run per 30 seconds, with status pages and AI root cause analysis as paid add-ons. Supercheck Cloud plans include Playwright minutes, k6 VU minutes, status pages and AI investigations, then bill extra minutes per minute. The calculator on the pricing page estimates both for your workload.",
      },
    ],
  },
  {
    slug: "datadog",
    vendorKey: "datadog",
    name: "Datadog",
    metaTitle: "Supercheck vs Datadog Synthetics",
    metaDescription:
      "Open-source Supercheck and Datadog Synthetic Monitoring compared: browser tests, k6 load testing, status pages, AI investigation, self-hosting and pricing.",
    title: "Supercheck vs Datadog Synthetics: browser monitoring without the full platform",
    intro:
      "Datadog Synthetic Monitoring is part of a large observability platform and bills browser tests per run. Supercheck focuses on testing, monitoring and incident response, is open source, and runs Playwright and k6 itself.",
    sourceUrl: "https://www.datadoghq.com/pricing/?product=synthetic-monitoring",
    tagline: "Synthetic browser tests without the full observability platform",
    glance: [
      { label: "Self-hosting", supercheck: "Free, open source", vendor: "Not listed" },
      { label: "k6 load testing", supercheck: "In every plan", vendor: "Results only" },
      { label: "Status pages", supercheck: "Included", vendor: "With Incident Management" },
    ],
    rows: [{ ...SELF_HOST, vendor: "No self-hosted edition listed" }],
    chooseSupercheck: [
      "You want to self-host, or need the source code under an open-source license",
      "You want to run your own Playwright and k6 scripts",
      "You want status pages and AI investigations included rather than priced as other products",
      "You want a monthly plan with usage included rather than per-run billing",
    ],
    chooseVendor: [
      "Your team already runs Datadog APM, logs and RUM, and wants synthetic results beside them",
      "You need mobile app tests, which Datadog sells per 100 runs",
    ],
    faq: [
      ...sharedFaq("Datadog"),
      {
        question: "Does Supercheck replace Datadog?",
        answer:
          "Not as a whole. Supercheck covers testing, synthetic and uptime monitoring, incidents and status pages. It does not collect APM traces, logs or infrastructure metrics. During an investigation its AI SRE can read from connectors, including Datadog events, Prometheus, Grafana, Loki, Tempo and Kubernetes.",
      },
    ],
  },
  {
    slug: "better-stack",
    vendorKey: "betterstack",
    name: "Better Stack",
    metaTitle: "Supercheck vs Better Stack",
    metaDescription:
      "Open-source Supercheck and Better Stack compared: uptime and Playwright monitoring, status pages, k6 load testing, self-hosting and pricing.",
    title: "Supercheck vs Better Stack: uptime, browser checks and status pages",
    intro:
      "Better Stack bundles uptime monitoring, on-call, logs and status pages as a hosted service. Supercheck is open source and centres on tests: Playwright tests that run as monitors, scheduled jobs and from CI, and k6 load tests that run as jobs and from CI, with status pages and incident investigation built in.",
    sourceUrl: "https://betterstack.com/pricing",
    tagline: "Uptime, browser checks, status pages and on-call",
    glance: [
      { label: "Self-hosting", supercheck: "Free, open source", vendor: "Not listed" },
      { label: "Shortest check", supercheck: SHORTEST, vendor: "30 seconds" },
      { label: "k6 load testing", supercheck: "In every plan", vendor: "Not listed" },
    ],
    rows: [
      { ...SELF_HOST, vendor: "No self-hosted edition listed" },
      { name: "Shortest check interval", supercheck: INTERVALS, vendor: "Up to 30 seconds" },
    ],
    chooseSupercheck: [
      "You want to self-host, or need the source code under an open-source license",
      "You want Playwright tests that also run as scheduled jobs and from CI, not only as monitors",
      "You track which requirements your tests cover",
      "You want load testing in the same tool",
    ],
    chooseVendor: [
      "You need 30-second checks",
      "You want on-call with phone and SMS alerts in the same product",
      "A free plan with 10 monitors and 1 status page covers your needs",
    ],
    faq: [
      ...sharedFaq("Better Stack"),
      {
        question: "Does Supercheck do on-call scheduling?",
        answer:
          "No. Supercheck sends alerts to email, Slack, Discord, Telegram, Microsoft Teams and webhooks, and opens incidents you can acknowledge and assign. For rotations and phone escalation, use a webhook preset that pages through PagerDuty, Jira Service Management, Splunk On-Call, Better Stack or incident.io.",
      },
    ],
  },
];

export const getComparison = (slug: string) => comparisons.find((c) => c.slug === slug);

/** Vendor-specific rows first, then the capability rows shared with the pricing page. */
export function comparisonRows(c: Comparison) {
  return [
    ...c.rows,
    ...CAPABILITY_ROWS.map((row) => ({ name: row.name, supercheck: row.supercheck, vendor: row[c.vendorKey] })),
  ];
}

export const ROW_STYLE: Record<string, { icon: ComponentType<{ className?: string }>; area: Area; chip?: string }> = {
  "Open source and self-hosting": { icon: Server, area: "automate" },
  "Where browser checks run": { icon: Globe, area: "monitor" },
  "Shortest check interval": { icon: Timer, area: "monitor" },
  "Scheduled production monitoring": { icon: Globe, area: "monitor" },
  "Parallel test runs": { icon: Layers, area: "automate" },
  "Trigger from CI/CD": { icon: GitBranch, area: "automate" },
  "Requirements traceability": { icon: Target, area: "automate" },
  "Browser recorder": { icon: MousePointerClick, area: "automate" },
  "AI test creation and repair": { icon: Sparkles, area: "ai" },
  "k6 load testing": { icon: K6Mark, area: "automate", chip: "bg-type-purple/10 text-type-purple" },
  "Status pages": { icon: Tally4, area: "communicate", chip: "bg-statuspage/10 text-statuspage" },
  "AI incident investigation": { icon: Sparkles, area: "ai" },
};

/** Icon and area colour for a comparison row, by name. */
// `chip` overrides the area colour where the app does too (status pages are green, DESIGN.md).
export const rowStyle = (name: string): { icon: ComponentType<{ className?: string }>; area: Area; chip?: string } =>
  ROW_STYLE[name] ?? { icon: ListChecks, area: "automate" };
