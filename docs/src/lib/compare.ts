// "Supercheck vs X" pages under /compare. Prices and the shared capability rows come
// from pricing-data.ts so the pricing page and these pages cannot drift. Every vendor
// claim written here was read from the vendor's own page in the month its COMPETITORS
// entry carries; re-verify before editing a row. Supercheck
// claims follow the constraints in the products.ts header: Supercheck Cloud is open for
// sign-up. Uptime monitors (HTTP, SSL, ping, port, MCP) run from Europe, US East and Asia Pacific
// (Singapore); browser synthetic monitors, Playwright tests and k6 load tests run in Europe.
import catalog from "../../../app/src/lib/billing/plan-catalog.json";
import type { ComponentType } from "react";
import { Cloud, GitBranch, Globe, Layers, ListChecks, MousePointerClick, Server, Sparkles, Tally4, Target, Timer } from "lucide-react";
import { K6Mark } from "../components/landing/tool-logos";
import type { Area } from "../components/landing/ui";
import { CAPABILITY_ROWS, COMPETITOR_AS_OF, COMPETITORS, MIN_SYNTHETIC_INTERVAL_MINUTES, type Competitor } from "./pricing-data";

type VendorKey = Exclude<Competitor["id"], "browserstack">;

export interface Comparison {
  slug: string;
  /** An in-depth guide linked under the intro. */
  guide?: { href: string; label: string };
  /** A vendor in the pricing table: its billing note and the shared capability rows come from pricing-data.ts. */
  vendorKey?: VendorKey;
  /** For a vendor not in the pricing table: how it charges and when it was read. Its rows must then cover every capability. */
  vendorFacts?: { asOf: string; billing: string };
  name: string;
  metaTitle: string;
  metaDescription: string;
  title: string;
  intro: string;
  sourceUrl: string;
  /** One line for comparison cards. */
  tagline: string;
  /** Rows shown before the shared capability rows, for facts read from this vendor's pages. */
  rows: { name: string; supercheck: string; vendor: string }[];
  chooseSupercheck: string[];
  chooseVendor: string[];
  faq: { question: string; answer: string }[];
}

const CLOUD = {
  name: "Hosted service",
  supercheck: `Supercheck Cloud, with a Free plan and a ${catalog.trial.durationDays}-day free trial, no card required`,
};

const SELF_HOST = {
  name: "Open source",
  supercheck: "Server is AGPL-3.0; CLI and recorder are Apache-2.0",
};

const INTERVALS = `${catalog.plus.limits.minCheckIntervalMinutes} minute for HTTP, website, ping, port and MCP monitors on paid plans; ${MIN_SYNTHETIC_INTERVAL_MINUTES} minutes for browser monitors`;

const CLOUD_REGION = {
  name: "Where browser checks run",
  supercheck: "Europe on Supercheck Cloud; uptime monitors (HTTP, SSL, ping, port, MCP) also run from US East and Asia Pacific (Singapore)",
};

/** A shared capability row for a vendor outside the pricing table: Supercheck's cell from pricing-data.ts, the vendor's as read. */
const cap = (name: string, vendor: string) => {
  const row = CAPABILITY_ROWS.find((r) => r.name === name);
  if (!row) throw new Error(`No capability row "${name}"`);
  return { name, supercheck: row.supercheck, vendor };
};

// `playwright: false` for a vendor that runs no Playwright tests, where the import question makes no sense.
const sharedFaq = (name: string, { playwright = true } = {}) => [
  {
    question: "Is Supercheck open source?",
    answer:
      "Yes. The app, worker and docs are AGPL-3.0-only, and the CLI and recorder are Apache-2.0. Supercheck Cloud runs it for you.",
  },
  {
    question: "Does Supercheck have a free plan?",
    answer: `Yes. Supercheck Cloud has a Free plan with ${catalog.free.limits.maxMonitors} uptime monitors checked every ${catalog.free.limits.minCheckIntervalMinutes} minutes from one location, ${catalog.free.limits.maxStatusPages} status page on its Supercheck address with up to ${catalog.free.limits.maxStatusPageSubscribers} subscribers, ${catalog.free.limits.maxTeamMembers} member and ${catalog.free.limits.maxProjects} project. New accounts start with a ${catalog.trial.durationDays}-day free trial with no card required, then move to the Free plan. Tests, browser monitors, jobs, load tests, AI and custom domains need Plus or Pro.`,
  },
  ...(playwright ? [{
    question: `Can I bring my Playwright tests from ${name}?`,
    answer:
      "Supercheck browser tests are standard Playwright Test scripts that import from @playwright/test. Tests written against plain Playwright usually need only their URLs and credentials moved into project variables and secrets. Code that depends on another vendor's own helpers or runtime needs to be rewritten.",
  }] : []),
];

export const comparisons: Comparison[] = [
  {
    slug: "checkly",
    guide: { href: "/blog/migrate-from-checkly", label: "Read the Checkly migration guide" },
    vendorKey: "checkly",
    name: "Checkly",
    metaTitle: "Supercheck vs Checkly",
    metaDescription:
      "Open-source Supercheck and Checkly compared: Playwright monitoring, k6 load testing, status pages, AI investigation, check locations and pricing.",
    title: "Supercheck vs Checkly: an open-source alternative for Playwright monitoring",
    intro:
      "Both run Playwright checks on a schedule and manage them as code. Checkly is a hosted service with a large location network. Supercheck runs on Supercheck Cloud, is open source, and adds k6 load testing, requirements coverage and status pages in the same plan.",
    sourceUrl: "https://www.checklyhq.com/pricing/",
    tagline: "Playwright monitoring, check locations and pricing",
    rows: [
      { ...CLOUD, vendor: "Hosted service with a free Hobby plan" },
      { ...CLOUD_REGION, vendor: "6 locations on Hobby and Starter, 21 on Team" },
      {
        name: "Shortest check interval",
        supercheck: INTERVALS,
        vendor: "2 minutes on Hobby, 1 minute on Starter, 30 seconds on Team",
      },
      { ...SELF_HOST, vendor: "No self-hosted edition listed. The Checkly CLI is Apache-2.0" },
    ],
    chooseSupercheck: [
      "You want k6 load tests, status pages and AI investigations in one plan instead of separate modules",
      "You trace tests back to requirements, or record tests with a browser extension",
      "You want the same Playwright tests to run as CI jobs, scheduled jobs and monitors",
      "You need the source code under an open-source license",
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
          "Checkly bills browser checks per run, and Playwright Check Suites one run per 30 seconds, with status pages and AI root cause analysis priced as separate modules that each have a free tier. Supercheck Cloud plans include Playwright minutes, k6 VU minutes, status pages and AI investigations, then bill extra minutes per minute. The calculator on the pricing page estimates both for your workload.",
      },
    ],
  },
  {
    slug: "datadog",
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    vendorKey: "datadog",
    name: "Datadog",
    metaTitle: "Supercheck vs Datadog Synthetics",
    metaDescription:
      "Open-source Supercheck and Datadog Synthetic Monitoring compared: browser tests, k6 load testing, status pages, AI investigation and pricing.",
    title: "Supercheck vs Datadog Synthetics: browser monitoring without the full platform",
    intro:
      "Datadog Synthetic Monitoring is part of a large observability platform and bills browser tests per run. Supercheck focuses on testing, monitoring and incident response, runs Playwright and k6 itself on Supercheck Cloud, and is open source.",
    sourceUrl: "https://www.datadoghq.com/pricing/?product=synthetic-monitoring",
    tagline: "Synthetic browser tests without the full observability platform",
    rows: [{ ...CLOUD, vendor: "Hosted, part of the Datadog platform" }, { ...SELF_HOST, vendor: "No self-hosted edition listed" }],
    chooseSupercheck: [
      "You want to run your own Playwright and k6 scripts",
      "You want status pages and AI investigations included rather than priced as other products",
      "You want a monthly plan with usage included rather than per-run billing",
      "You need the source code under an open-source license",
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
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    vendorKey: "betterstack",
    name: "Better Stack",
    metaTitle: "Supercheck vs Better Stack",
    metaDescription:
      "Open-source Supercheck and Better Stack compared: uptime and Playwright monitoring, status pages, k6 load testing and pricing.",
    title: "Supercheck vs Better Stack: uptime, browser checks and status pages",
    intro:
      "Better Stack bundles uptime monitoring, on-call, logs and status pages as a hosted service. Supercheck runs on Supercheck Cloud, is open source and centres on tests: Playwright tests that run as monitors, scheduled jobs and from CI, and k6 load tests that run as jobs and from CI, with status pages and incident investigation built in.",
    sourceUrl: "https://betterstack.com/pricing",
    tagline: "Uptime, browser checks, status pages and on-call",
    rows: [
      { ...CLOUD, vendor: "Hosted service with a free tier" },
      { name: "Shortest check interval", supercheck: INTERVALS, vendor: "Up to 30 seconds" },
      { ...SELF_HOST, vendor: "No self-hosted edition listed" },
    ],
    chooseSupercheck: [
      "You want Playwright tests that also run as scheduled jobs and from CI, not only as monitors",
      "You track which requirements your tests cover",
      "You want load testing in the same tool",
      "You need the source code under an open-source license",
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
  {
    slug: "uptime-kuma",
    name: "Uptime Kuma",
    metaTitle: "Supercheck vs Uptime Kuma",
    metaDescription:
      "Uptime Kuma's uptime checks and status pages compared with Supercheck Cloud's Playwright tests, k6 load tests, incidents and status pages.",
    title: "Supercheck vs Uptime Kuma: open-source uptime checks or full test monitoring",
    intro:
      "Both are open source. Uptime Kuma is a lightweight uptime monitor with many check types and status pages that you run on your own server. Supercheck runs on Supercheck Cloud with no server to maintain: Playwright tests run as monitors, scheduled jobs and from CI, with k6 load tests, incidents and AI investigation.",
    sourceUrl: "https://github.com/louislam/uptime-kuma",
    vendorFacts: {
      asOf: COMPETITOR_AS_OF,
      billing:
        "Uptime Kuma is free under the MIT license and runs on your own server with Docker or Node.js. Its README lists no hosted plan by the project.",
    },
    tagline: "Uptime checks vs Playwright tests, and status pages",
    rows: [
      { ...CLOUD, vendor: "No hosted plan listed" },
      { name: "Shortest check interval", supercheck: INTERVALS, vendor: "20 seconds" },
      cap("Scheduled production monitoring", "HTTP(s), keyword, JSON query, TCP, ping, DNS, WebSocket, push and Docker containers"),
      cap("Parallel test runs", "Not listed"),
      cap("Trigger from CI/CD", "Not listed"),
      cap("Requirements traceability", "Not listed"),
      cap("Browser recorder", "Not listed"),
      cap("AI test creation and repair", "Not listed"),
      cap("k6 load testing", "Not listed"),
      cap("Status pages", "Multiple status pages, mapped to your own domains"),
      cap("AI incident investigation", "Not listed"),
      { ...SELF_HOST, vendor: "MIT license. Self-hosted with Docker or Node.js" },
    ],
    chooseSupercheck: [
      "You want a hosted service with no server to maintain",
      "You want to test user journeys with Playwright, not only check that a URL answers",
      "You want load testing in the same tool",
      "You want incidents and AI investigation next to your monitors",
    ],
    chooseVendor: [
      "You need simple uptime checks every 20 seconds and nothing else",
      "You want a single small container with 90+ notification services",
      "You monitor Docker containers or game servers directly",
    ],
    faq: [
      ...sharedFaq("Uptime Kuma", { playwright: false }),
      {
        question: "Does Uptime Kuma run Playwright tests?",
        answer:
          "Its README lists no Playwright support. Its beta Browser Engine monitor loads a page in Chromium but does not run Playwright test scripts. Supercheck runs standard Playwright Test scripts as monitors, jobs and from CI.",
      },
    ],
  },
  {
    slug: "oneuptime",
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    name: "OneUptime",
    metaTitle: "Supercheck vs OneUptime",
    metaDescription:
      "Two open-source monitoring platforms compared: Playwright monitors, k6 load testing, status pages, incidents, AI investigation and pricing.",
    title: "Supercheck vs OneUptime: two open-source monitoring platforms",
    intro:
      "Both are open source and run as hosted services, with Playwright browser monitors, status pages, incidents and AI. OneUptime adds on-call, logs and telemetry. Supercheck centres on tests: Playwright tests that also run as scheduled jobs and from CI, k6 load tests and requirements coverage.",
    sourceUrl: "https://oneuptime.com/pricing",
    vendorFacts: {
      asOf: COMPETITOR_AS_OF,
      billing:
        "The Apache 2.0 Community Edition is free to self-host. OneUptime Cloud has a free plan, Growth at $22 and Scale at $99 (paid plans from $22 a user), with active monitors at $1 per monitor a month and AI at $0.02 per 1,000 tokens.",
    },
    tagline: "Open-source monitors, status pages, incidents and AI",
    rows: [
      { ...CLOUD, vendor: "OneUptime Cloud, with a free plan" },
      { name: "Shortest check interval", supercheck: INTERVALS, vendor: "Every minute; synthetic (browser) monitors every 5 minutes or longer" },
      cap("Scheduled production monitoring", "Uptime and API monitors, and synthetic monitors that run Playwright scripts in Chromium and Firefox"),
      cap("Parallel test runs", "4 synthetic runs at once per probe"),
      cap("Trigger from CI/CD", "Not listed"),
      cap("Requirements traceability", "Not listed"),
      cap("Browser recorder", "Not listed"),
      cap("AI test creation and repair", "Not listed"),
      cap("k6 load testing", "Not listed"),
      cap("Status pages", "1 on Free, unlimited on Growth and above"),
      cap("AI incident investigation", "Root cause suggestions and runbook generation, billed per token"),
      // https://github.com/OneUptime/oneuptime/blob/master/LICENSE (ee/ is under ee/LICENSE)
      { ...SELF_HOST, vendor: "Apache 2.0 except the ee/ directory. Community Edition free to self-host" },
    ],
    chooseSupercheck: [
      "You want Playwright tests that also run as scheduled jobs and from CI, not only as monitors",
      "You want k6 load testing and requirements coverage in the same tool",
    ],
    chooseVendor: [
      "You want on-call, logs and telemetry in the same open-source product",
      "Your Playwright monitors fit its scripting limits (check OneUptime's docs before migrating)",
      "You prefer the Apache 2.0 license for the self-hosted edition",
    ],
    faq: [
      ...sharedFaq("OneUptime"),
      {
        question: "How do the licenses differ?",
        answer:
          "Supercheck's app, worker and docs are AGPL-3.0-only, and its CLI and recorder are Apache-2.0. OneUptime's repository is Apache 2.0 except its ee/ directory, which is under the OneUptime Enterprise License.",
      },
    ],
  },
  {
    slug: "grafana-cloud-k6",
    guide: { href: "/blog/scheduled-k6-load-tests", label: "Read the scheduled k6 load tests guide" },
    name: "Grafana Cloud k6",
    metaTitle: "Supercheck vs Grafana Cloud k6",
    metaDescription:
      "Supercheck and Grafana Cloud k6 and Synthetic Monitoring compared: k6 load testing, browser checks with Playwright or k6 browser, status pages and pricing.",
    title: "Supercheck vs Grafana Cloud k6: load testing and synthetic monitoring",
    intro:
      "Both run k6 load tests. Grafana Cloud k6 is the hosted k6 service, and Grafana Cloud Synthetic Monitoring adds API checks and k6 browser checks inside the Grafana observability stack. Supercheck runs on Supercheck Cloud, is open source, writes browser checks in Playwright, and includes status pages and incidents.",
    sourceUrl: "https://grafana.com/pricing/",
    vendorFacts: {
      asOf: COMPETITOR_AS_OF,
      billing:
        "Grafana Cloud's free tier includes 500 k6 virtual user hours and 10,000 browser test executions a month. Pro has a $19 monthly platform fee, then $0.15 a virtual user hour, $5 per 10,000 API test executions and $50 per 10,000 browser test executions.",
    },
    tagline: "k6 load testing and synthetic checks",
    rows: [
      { ...CLOUD, vendor: "Grafana Cloud, with a free tier" },
      { name: "Shortest check interval", supercheck: INTERVALS, vendor: "10 seconds for API checks; 60 seconds for scripted and browser checks" },
      cap("Scheduled production monitoring", "HTTP, ping, DNS, TCP, traceroute, multi-step HTTP, k6 scripted and k6 browser checks"),
      cap("Parallel test runs", "Not listed"),
      cap("Trigger from CI/CD", "Not listed"),
      cap("Requirements traceability", "Not listed"),
      cap("Browser recorder", "Not listed"),
      cap("AI test creation and repair", "Not listed"),
      cap("k6 load testing", "500 virtual user hours free, then $0.15 a virtual user hour"),
      cap("Status pages", "Not listed"),
      cap("AI incident investigation", "Grafana Assistant, billed per active AI user"),
      { ...SELF_HOST, vendor: "k6 itself is AGPL-3.0. Grafana Cloud k6 and Synthetic Monitoring are hosted; private probes run in your network" },
    ],
    chooseSupercheck: [
      "You want browser checks written in Playwright rather than k6 browser",
      "You want status pages and incidents next to your tests",
      "You want the source of the whole product, including the scheduler, under an open-source license",
    ],
    chooseVendor: [
      "You already run Grafana Cloud for metrics, logs and traces",
      "You need very large load tests on managed infrastructure",
      "You want API checks every 10 seconds",
    ],
    faq: [
      ...sharedFaq("Grafana Cloud", { playwright: false }),
      {
        question: "Can I run my existing k6 scripts in Supercheck?",
        answer:
          "Supercheck runs standard k6 scripts as jobs and from CI, up to 1,000 virtual users and 60 minutes a run. k6 browser scripts are not supported; write browser checks as Playwright tests instead. Scripts that rely on Grafana Cloud-only features, such as cloud execution options, need those parts removed.",
      },
    ],
  },
  {
    slug: "uptimerobot",
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    name: "UptimeRobot",
    metaTitle: "Supercheck vs UptimeRobot",
    metaDescription:
      "Open-source Supercheck and UptimeRobot compared: uptime checks, Playwright browser monitoring, status pages, incidents and pricing.",
    title: "Supercheck vs UptimeRobot: uptime checks or full test monitoring",
    intro:
      "UptimeRobot is a hosted uptime monitor with a free plan, short check intervals and many status pages. Supercheck runs on Supercheck Cloud, is open source, and goes past uptime: Playwright tests run as monitors, scheduled jobs and from CI, with k6 load tests, incidents and AI investigation.",
    sourceUrl: "https://uptimerobot.com/pricing/",
    vendorFacts: {
      asOf: COMPETITOR_AS_OF,
      billing:
        "UptimeRobot has a free plan with 50 monitors at 5-minute intervals. On annual billing, paid plans start at $12 a month for Solo, $39 for Team and $79 for Scale. Monthly billing costs more.",
    },
    tagline: "Uptime checks vs Playwright tests, and status pages",
    rows: [
      { ...CLOUD, vendor: "Hosted service with a free plan" },
      { name: "Shortest check interval", supercheck: INTERVALS, vendor: "5 minutes on Free, down to 15 seconds on Scale" },
      cap("Scheduled production monitoring", "HTTP(S), keyword, ping, port, API, UDP, DNS, SSL, domain expiry and heartbeat; no browser checks listed"),
      cap("Parallel test runs", "Not listed"),
      cap("Trigger from CI/CD", "Not listed"),
      cap("Requirements traceability", "Not listed"),
      cap("Browser recorder", "Not listed"),
      cap("AI test creation and repair", "Not listed"),
      cap("k6 load testing", "Not listed"),
      cap("Status pages", "1 on Free, 3 on Solo, 100 on Team, unlimited on Scale"),
      cap("AI incident investigation", "Not listed"),
      { ...SELF_HOST, vendor: "No self-hosted edition listed" },
    ],
    chooseSupercheck: [
      "You need to test logins, checkouts and other user journeys in a real browser",
      "You want load testing and incident investigation in the same tool",
      "You need the source code under an open-source license",
    ],
    chooseVendor: [
      "You only need uptime checks, and a free plan with 50 monitors covers you",
      "You need checks every 15 to 30 seconds",
      "You need dozens of status pages",
    ],
    faq: [
      ...sharedFaq("UptimeRobot", { playwright: false }),
      {
        question: "Does UptimeRobot run browser tests?",
        answer:
          "Its pricing page lists HTTP, keyword, ping, port, API, UDP, DNS, SSL, domain expiry and heartbeat monitors, and no browser or Playwright checks. Supercheck runs Playwright tests in a real browser as monitors.",
      },
    ],
  },
];

export const getComparison = (slug: string) => comparisons.find((c) => c.slug === slug);

/** When the vendor's pages were read, and how it charges: from the pricing table, or from the comparison itself. */
export function vendorPricing(c: Comparison): { asOf: string; billing: string } {
  const listed = c.vendorKey ? COMPETITORS.find((v) => v.id === c.vendorKey) : undefined;
  if (listed) return { asOf: listed.asOf, billing: `${listed.billing} ${listed.note}` };
  if (!c.vendorFacts) throw new Error(`${c.slug}: needs vendorKey or vendorFacts`);
  return c.vendorFacts;
}

/** Vendor-specific rows first, then the capability rows shared with the pricing page. */
export function comparisonRows(c: Comparison) {
  return [
    ...c.rows,
    ...(c.vendorKey ? CAPABILITY_ROWS.map((row) => ({ name: row.name, supercheck: row.supercheck, vendor: row[c.vendorKey!] })) : []),
  ];
}

export const ROW_STYLE: Record<string, { icon: ComponentType<{ className?: string }>; area: Area; chip?: string }> = {
  "Hosted service": { icon: Cloud, area: "monitor" },
  "Open source": { icon: Server, area: "automate" },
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
