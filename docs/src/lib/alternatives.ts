// "X alternatives" pages under /alternatives. Unlike /compare, each page lists several
// options with their trade-offs; Supercheck is one entry. Third-party facts were read
// from each project's own pricing page, docs, README or LICENSE in `asOf`; re-verify an
// entry before editing it, and never state a price or limit that was not read there.
import catalog from "../../../app/src/lib/billing/plan-catalog.json";
import { COMPETITOR_AS_OF, MIN_SYNTHETIC_INTERVAL_MINUTES } from "./pricing-data";

export interface AlternativeOption {
  name: string;
  href: string;
  summary: string;
  license: string;
  selfHost: string;
  hosted: string;
  checks: string;
  bestFor: string;
  limits: string;
  /** Primary source the details were read from; omitted for Supercheck. */
  source?: string;
}

export interface AlternativesPage {
  slug: string;
  name: string;
  asOf: string;
  metaTitle: string;
  metaDescription: string;
  title: string;
  intro: string;
  criteria: string[];
  options: AlternativeOption[];
  faq: { question: string; answer: string }[];
}

const supercheck = (bestFor: string): AlternativeOption => ({
  name: "Supercheck",
  href: "/",
  summary:
    "Open-source testing, monitoring and AI SRE. Playwright tests run as monitors, scheduled jobs and from CI, and k6 load tests run as jobs and from CI, with incidents and status pages in the same app.",
  license: "AGPL-3.0 for the server; Apache-2.0 for the CLI and recorder",
  selfHost: "Yes, with an installer for Ubuntu 22.04+ and Debian 12+",
  hosted: `Supercheck Cloud is coming soon: ${catalog.plus.name} $${catalog.plus.monthlyPriceCents / 100} and ${catalog.pro.name} $${catalog.pro.monthlyPriceCents / 100} a month, after a ${catalog.trial.durationDays}-day trial`,
  checks: "HTTP, website and SSL, ping, port, heartbeat, MCP, AI endpoint and Playwright browser monitors, plus Playwright and k6 tests",
  bestFor,
  limits: `Browser monitors run at most every ${MIN_SYNTHETIC_INTERVAL_MINUTES} minutes. On Cloud, browser checks run in Europe. Self-hosting needs Linux with at least 2 vCPU and 4 GB RAM`,
});

export const alternatives: AlternativesPage[] = [
  {
    slug: "checkly",
    name: "Checkly",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Checkly alternatives",
    metaDescription:
      "Five Checkly alternatives for Playwright and synthetic monitoring, including open-source and self-hosted options, with licenses, pricing models and trade-offs.",
    title: "Checkly alternatives for Playwright and synthetic monitoring",
    intro:
      "Checkly runs API and Playwright browser checks from a hosted location network and bills browser checks per run. Teams look elsewhere when they want to self-host, need load testing in the same tool, or want a different pricing model. These are the main options.",
    criteria: [
      "Does it run your existing Playwright tests, or does it need its own script format?",
      "Can you self-host it, and under what license?",
      "How is browser time billed: per run, per minute or per execution?",
      "Where do checks run, and how often can they run?",
      "Are status pages, load testing and incident tooling included or separate?",
    ],
    options: [
      supercheck("Teams that want Playwright monitoring, k6 load tests and status pages in one open-source tool they can self-host"),
      {
        name: "Grafana Cloud Synthetic Monitoring",
        href: "https://grafana.com/products/cloud/synthetic-monitoring/",
        summary: "Synthetic checks inside Grafana Cloud, including k6 browser checks, with results in Grafana dashboards.",
        license: "The synthetic monitoring agent is Apache-2.0",
        selfHost: "The service runs in Grafana Cloud; the probe agent's source is public",
        hosted: "Free tier with 10,000 browser and 100,000 API test executions a month",
        checks: "HTTP, ping, DNS, TCP, traceroute, multi-step, scripted and k6 browser checks",
        bestFor: "Teams already on Grafana Cloud who want checks beside their dashboards",
        limits: "Browser checks are k6 browser scripts, not Playwright Test files. Usage beyond the free tier is billed per 10,000 executions",
        source: "https://grafana.com/docs/grafana-cloud/testing/synthetic-monitoring/",
      },
      {
        name: "Datadog Synthetic Monitoring",
        href: "/compare/datadog",
        summary: "Browser, API and mobile tests as part of the Datadog observability platform.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Browser tests $12 per 1,000 runs on annual billing ($18 on demand); API tests $5 per 10,000 runs",
        checks: "Browser, API and mobile app tests",
        bestFor: "Teams that already use Datadog APM and logs",
        limits: "A run covers up to 25 steps. Parallel CI runs need an add-on from $79 a month",
        source: "https://www.datadoghq.com/pricing/?product=synthetic-monitoring",
      },
      {
        name: "Better Stack",
        href: "/compare/better-stack",
        summary: "Uptime monitoring, on-call, status pages and logs as one hosted service.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free tier with 10 monitors and 1 status page; Playwright minutes at $1 per 100",
        checks: "Uptime and heartbeat monitors, Playwright checks, checks every 30 seconds",
        bestFor: "Teams that want uptime, on-call and status pages from one vendor",
        limits: "Extra status pages and responder licenses are billed separately",
        source: "https://betterstack.com/pricing",
      },
      {
        name: "Playwright on a CI schedule",
        href: "https://playwright.dev/",
        summary: "Run your Playwright suite from a scheduled CI pipeline and alert on failure from the pipeline.",
        license: "Playwright is Apache-2.0",
        selfHost: "Yes, on your CI runners",
        hosted: "Your CI provider's pricing",
        checks: "Whatever your Playwright tests check",
        bestFor: "A handful of journeys, when you already have CI minutes and on-call tooling",
        limits: "No uptime history, status pages or incident records. Scheduled CI runs can start late when runners are busy",
        source: "https://github.com/microsoft/playwright",
      },
    ],
    faq: [
      {
        question: "Is there an open-source Checkly alternative?",
        answer:
          "Yes. Supercheck is open source (the server is AGPL-3.0) and runs Playwright tests as scheduled monitors, with k6 load tests and status pages. Grafana's synthetic monitoring agent is Apache-2.0, though the service around it is Grafana Cloud.",
      },
      {
        question: "Can I self-host Playwright monitoring?",
        answer:
          "Yes. Supercheck installs on an Ubuntu or Debian server and runs Playwright monitors in isolated sandboxes. You can also run Playwright from a scheduled CI pipeline, without uptime history or status pages.",
      },
    ],
  },
  {
    slug: "uptime-kuma",
    name: "Uptime Kuma",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Uptime Kuma alternatives",
    metaDescription:
      "Uptime Kuma alternatives compared: open-source and hosted uptime monitoring with status pages, including tools that add Playwright browser checks.",
    title: "Uptime Kuma alternatives for self-hosted uptime monitoring",
    intro:
      "Uptime Kuma is a popular MIT-licensed, self-hosted monitor with many check types, 20-second intervals and status pages. Teams look for alternatives when they need browser checks of full user journeys, configuration as code, a hosted service, or incident tooling. These are the main options.",
    criteria: [
      "Self-hosted, hosted, or both?",
      "Which checks you need: HTTP and TCP only, or real browser journeys too",
      "Whether monitors live in a config file in your repository",
      "Status pages with subscribers and custom domains",
      "What happens after an alert: incidents, investigation, updates to users",
    ],
    options: [
      supercheck("Teams that have outgrown uptime-only checks and want Playwright journeys, incidents and status pages, still self-hosted"),
      {
        name: "Uptime Kuma",
        href: "https://github.com/louislam/uptime-kuma",
        summary: "The baseline: a self-hosted monitor with a web UI, many check types and status pages.",
        license: "MIT",
        selfHost: "Yes, with Docker or Node.js",
        hosted: "None listed in the project README",
        checks: "HTTP(s), keyword, JSON query, TCP, ping, DNS, WebSocket, push, Docker containers and more",
        bestFor: "Simple self-hosted uptime checks with a large choice of notification services",
        limits: "Its beta Browser Engine monitor loads a page in Chromium; it does not run Playwright test scripts",
        source: "https://github.com/louislam/uptime-kuma",
      },
      {
        name: "Gatus",
        href: "https://github.com/TwiN/gatus",
        summary: "A self-hosted health dashboard configured entirely from a YAML file.",
        license: "Apache-2.0",
        selfHost: "Yes",
        hosted: "Not covered here",
        checks: "HTTP, ICMP, TCP, DNS and SSH",
        bestFor: "Teams that want monitors defined as code with no database UI to manage",
        limits: "No browser or Playwright checks listed",
        source: "https://github.com/TwiN/gatus",
      },
      {
        name: "OpenStatus",
        href: "https://www.openstatus.dev/",
        summary: "Open-source status pages and uptime monitoring, also offered as a hosted service with multi-region checks.",
        license: "AGPL-3.0",
        selfHost: "The code is open source",
        hosted: "Free Hobby plan with 1 monitor at 10-minute intervals; Starter $30 a month with 20 monitors at 1 minute",
        checks: "Uptime monitoring from several regions",
        bestFor: "Teams whose main need is a public status page with uptime checks",
        limits: "White-label and SSO are paid add-ons on the hosted plans",
        source: "https://www.openstatus.dev/pricing",
      },
      {
        name: "UptimeRobot",
        href: "https://uptimerobot.com/",
        summary: "A long-running hosted uptime service with a generous free plan.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free plan with 50 monitors at 5-minute intervals; paid plans from Solo, with 60-second checks",
        checks: "HTTP, keyword, ping, port and API monitors, SSL and domain expiry",
        bestFor: "Many simple monitors with no server to run",
        limits: "Shorter intervals need higher plans: 30 seconds on Team, 15 seconds on Scale",
        source: "https://uptimerobot.com/pricing/",
      },
    ],
    faq: [
      {
        question: "Can Uptime Kuma run Playwright browser checks?",
        answer:
          "Its beta Browser Engine monitor loads a page in Chromium, but it does not run Playwright test scripts. Supercheck runs Playwright tests as synthetic monitors, so you can check a login or checkout flow, and it is self-hosted and open source as well.",
      },
      {
        question: "Which alternative keeps monitors in a config file?",
        answer:
          "Gatus is configured from YAML. Supercheck keeps monitors, tests and requirements in supercheck.config.ts and syncs them with its CLI.",
      },
    ],
  },
  {
    slug: "better-stack",
    name: "Better Stack",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Better Stack alternatives",
    metaDescription:
      "Better Stack alternatives for uptime monitoring, status pages and Playwright checks, including open-source and self-hosted tools, with trade-offs.",
    title: "Better Stack alternatives for uptime monitoring and status pages",
    intro:
      "Better Stack bundles uptime monitoring, on-call, status pages and logs as one hosted service, with Playwright checks billed by the minute. Teams look elsewhere when they want to self-host, keep tests in their repository, or split the tools differently. These are the main options.",
    criteria: [
      "Self-hosted, hosted, or both?",
      "Do you need on-call with phone and SMS alerts, or only alerts to chat and email?",
      "How are browser checks billed: per minute, per run or per plan?",
      "How many status pages are included, and can they use your domain?",
      "Do Playwright checks use your existing tests?",
    ],
    options: [
      supercheck("Teams that want Playwright monitors, k6 load tests, incidents and status pages in one open-source tool they can self-host"),
      {
        name: "Checkly",
        href: "/compare/checkly",
        summary: "Hosted API and Playwright browser checks, managed as code with a CLI.",
        license: "Commercial; the Checkly CLI is Apache-2.0",
        selfHost: "No self-hosted edition listed",
        hosted: "Free Hobby plan with 1,000 browser runs a month; Starter and Team plans from $24 and $64 a month on annual billing",
        checks: "API and Playwright browser checks",
        bestFor: "Teams that want Playwright checks as code with many locations",
        limits: "Status pages and AI root cause analysis are separate modules: a free Hobby tier, then paid Starter and Team tiers",
        source: "https://www.checklyhq.com/pricing/",
      },
      {
        name: "UptimeRobot",
        href: "/alternatives/uptimerobot",
        summary: "A long-running hosted uptime service with a free plan and status pages.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free plan with 50 monitors at 5-minute intervals; paid plans add 60-, 30- and 15-second intervals",
        checks: "HTTP, keyword, ping, port, API, UDP, DNS and heartbeat monitors, SSL and domain expiry",
        bestFor: "Many simple uptime monitors with status pages and no server to run",
        limits: "No browser or Playwright monitor on its pricing page",
        source: "https://uptimerobot.com/pricing/",
      },
      {
        name: "Uptime Kuma",
        href: "https://github.com/louislam/uptime-kuma",
        summary: "A self-hosted monitor with a web UI, many check types and status pages.",
        license: "MIT",
        selfHost: "Yes, with Docker or Node.js",
        hosted: "None listed in the project README",
        checks: "HTTP(s), keyword, JSON query, TCP, ping, DNS, WebSocket, push and Docker containers",
        bestFor: "Simple self-hosted uptime checks with a large choice of notification services",
        limits: "No on-call scheduling listed, and no Playwright test scripts",
        source: "https://github.com/louislam/uptime-kuma",
      },
    ],
    faq: [
      {
        question: "Is there an open-source Better Stack alternative?",
        answer:
          "Yes. Supercheck is open source (the server is AGPL-3.0) with uptime monitors, Playwright monitors and status pages. Uptime Kuma is MIT-licensed and covers self-hosted uptime checks and status pages.",
      },
      {
        question: "Which alternative covers on-call?",
        answer:
          "Supercheck does not schedule on-call. It sends alerts to email, Slack, Discord, Telegram, Microsoft Teams and webhooks, and opens incidents you can acknowledge and assign. For rotations and phone escalation, a webhook can page through a dedicated on-call tool.",
      },
    ],
  },
  {
    slug: "datadog-synthetics",
    name: "Datadog Synthetics",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Datadog Synthetics alternatives",
    metaDescription:
      "Datadog Synthetic Monitoring alternatives for browser and API checks, including open-source and self-hosted options, with pricing models and trade-offs.",
    title: "Datadog Synthetics alternatives for browser and API monitoring",
    intro:
      "Datadog Synthetic Monitoring is part of the Datadog platform and bills browser and API tests per run. Teams look elsewhere when they do not need the full platform, want to self-host, or prefer a plan with usage included. These are the main options.",
    criteria: [
      "Do you need the checks inside an observability platform, or standalone?",
      "Can you self-host it, and under what license?",
      "How are tests billed: per run, per minute or per plan?",
      "Does it run your own Playwright scripts?",
      "Are status pages and incident tooling included?",
    ],
    options: [
      supercheck("Teams that want Playwright monitoring, k6 load tests and status pages in one open-source tool they can self-host"),
      {
        name: "Checkly",
        href: "/compare/checkly",
        summary: "Hosted API and Playwright browser checks, managed as code with a CLI.",
        license: "Commercial; the Checkly CLI is Apache-2.0",
        selfHost: "No self-hosted edition listed",
        hosted: "Free Hobby plan with 1,000 browser runs a month; Starter and Team plans from $24 and $64 a month on annual billing",
        checks: "API and Playwright browser checks",
        bestFor: "Teams that want Playwright checks as code with many locations",
        limits: "Status pages and AI root cause analysis are separate modules: a free Hobby tier, then paid Starter and Team tiers",
        source: "https://www.checklyhq.com/pricing/",
      },
      {
        name: "Better Stack",
        href: "/alternatives/better-stack",
        summary: "Uptime monitoring, on-call, status pages and logs as one hosted service.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free tier with 10 monitors and 1 status page; Playwright minutes at $1 per 100",
        checks: "Uptime and heartbeat monitors and Playwright checks, up to every 30 seconds",
        bestFor: "Teams that want uptime, on-call and status pages from one vendor",
        limits: "Extra status pages and responder licenses are billed separately",
        source: "https://betterstack.com/pricing",
      },
      {
        name: "Grafana Cloud Synthetic Monitoring",
        href: "https://grafana.com/products/cloud/synthetic-monitoring/",
        summary: "Synthetic checks inside Grafana Cloud, including k6 browser checks, with results in Grafana dashboards.",
        license: "The synthetic monitoring agent is Apache-2.0",
        selfHost: "The service runs in Grafana Cloud; the probe agent's source is public",
        hosted: "Free tier with 10,000 browser and 100,000 API test executions a month",
        checks: "HTTP, ping, DNS, TCP, traceroute, multi-step, scripted and k6 browser checks",
        bestFor: "Teams already on Grafana Cloud who want checks beside their dashboards",
        limits: "Browser checks are k6 browser scripts, not Playwright Test files",
        source: "https://grafana.com/docs/grafana-cloud/testing/synthetic-monitoring/",
      },
    ],
    faq: [
      {
        question: "Is there an open-source Datadog Synthetics alternative?",
        answer:
          "Yes. Supercheck is open source (the server is AGPL-3.0) and runs Playwright browser tests as monitors, with k6 load tests and status pages. It does not collect APM traces, logs or infrastructure metrics.",
      },
      {
        question: "Does Datadog charge for tests run from CI?",
        answer:
          "Datadog's pricing page says tests run in CI count toward your API and browser test run quotas, and that running them in parallel needs an additional add-on.",
      },
    ],
  },
  {
    slug: "uptimerobot",
    name: "UptimeRobot",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "UptimeRobot alternatives",
    metaDescription:
      "UptimeRobot alternatives for uptime monitoring and status pages, including open-source and self-hosted tools and options with Playwright browser checks.",
    title: "UptimeRobot alternatives for uptime monitoring and status pages",
    intro:
      "UptimeRobot is a hosted uptime service with a free plan, many simple monitor types and status pages. Teams look elsewhere when they want to self-host, check full browser journeys, or keep monitors in a repository. These are the main options.",
    criteria: [
      "Self-hosted, hosted, or both?",
      "Which checks you need: HTTP and ping only, or real browser journeys too",
      "How short the check interval must be",
      "How many status pages you need, and whether subscribers can sign up",
      "What happens after an alert: incidents, investigation, updates to users",
    ],
    options: [
      supercheck("Teams that have outgrown uptime-only checks and want Playwright journeys, incidents and status pages, self-hosted if they choose"),
      {
        name: "Uptime Kuma",
        href: "https://github.com/louislam/uptime-kuma",
        summary: "A self-hosted monitor with a web UI, many check types and status pages.",
        license: "MIT",
        selfHost: "Yes, with Docker or Node.js",
        hosted: "None listed in the project README",
        checks: "HTTP(s), keyword, JSON query, TCP, ping, DNS, WebSocket, push and Docker containers, at 20-second intervals",
        bestFor: "Simple self-hosted uptime checks that look like UptimeRobot",
        limits: "Its beta Browser Engine monitor loads a page in Chromium; it does not run Playwright test scripts",
        source: "https://github.com/louislam/uptime-kuma",
      },
      {
        name: "Better Stack",
        href: "/alternatives/better-stack",
        summary: "Uptime monitoring, on-call, status pages and logs as one hosted service.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free tier with 10 monitors and 1 status page; Playwright minutes at $1 per 100",
        checks: "Uptime and heartbeat monitors and Playwright checks, up to every 30 seconds",
        bestFor: "Teams that want uptime, on-call and status pages from one vendor",
        limits: "Extra status pages and responder licenses are billed separately",
        source: "https://betterstack.com/pricing",
      },
      {
        name: "OpenStatus",
        href: "https://www.openstatus.dev/",
        summary: "Open-source status pages and uptime monitoring, also offered as a hosted service with multi-region checks.",
        license: "AGPL-3.0",
        selfHost: "The code is open source",
        hosted: "Free Hobby plan with 1 monitor at 10-minute intervals; Starter $30 a month with 20 monitors at 1 minute",
        checks: "Uptime monitoring from several regions",
        bestFor: "Teams whose main need is a public status page with uptime checks",
        limits: "White-label and SSO are paid add-ons on the hosted plans",
        source: "https://www.openstatus.dev/pricing",
      },
    ],
    faq: [
      {
        question: "Is there a self-hosted UptimeRobot alternative?",
        answer:
          "Yes. Uptime Kuma is MIT-licensed and self-hosted, with HTTP, TCP, ping and DNS monitors and status pages. Supercheck is also self-hostable and adds Playwright browser monitors, k6 load tests and incidents.",
      },
      {
        question: "Does UptimeRobot run browser checks?",
        answer:
          "Its pricing page lists HTTPS, keyword, ping, port, API, UDP, DNS and heartbeat monitors, and no browser or Playwright monitor. Supercheck runs Playwright tests as monitors, so you can check a login or checkout flow.",
      },
    ],
  },
];

export const getAlternative = (slug: string) => alternatives.find((a) => a.slug === slug);
