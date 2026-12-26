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
  /** Omitted for Supercheck: its self-hosting lives on the self-hosted docs pages. */
  selfHost?: string;
  hosted: string;
  checks: string;
  bestFor: string;
  limits: string;
  /** Primary source the details were read from; omitted for Supercheck. */
  source?: string;
}

export interface AlternativesPage {
  slug: string;
  /** An in-depth guide linked under the intro. */
  guide?: { href: string; label: string };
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
    "Hosted testing, monitoring and AI SRE on Supercheck Cloud, with no server to run. Playwright tests run as monitors, scheduled jobs and from CI, and k6 load tests run as jobs and from CI, with incidents and status pages in the same app. Open source.",
  license: "AGPL-3.0 for the server; Apache-2.0 for the CLI and recorder",
  hosted: `Supercheck Cloud has a Free plan, and ${catalog.plus.name} $${catalog.plus.monthlyPriceCents / 100} or ${catalog.pro.name} $${catalog.pro.monthlyPriceCents / 100} a month after a ${catalog.trial.durationDays}-day free trial with no card required`,
  checks: "HTTP, website and SSL, ping, port, heartbeat, MCP, AI endpoint and Playwright browser monitors, plus Playwright and k6 tests",
  bestFor,
  limits: `Browser monitors run no more often than every ${MIN_SYNTHETIC_INTERVAL_MINUTES} minutes. On Supercheck Cloud, uptime monitors (HTTP, SSL, ping, port, MCP) run from Europe, US East and Asia Pacific (Singapore); browser synthetic monitors run in Europe`,
});

export const alternatives: AlternativesPage[] = [
  {
    slug: "checkly",
    guide: { href: "/blog/migrate-from-checkly", label: "Read the Checkly migration guide" },
    name: "Checkly",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Checkly alternatives for Playwright monitoring",
    metaDescription:
      "Eight Checkly alternatives for Playwright and synthetic monitoring, including hosted and open-source options, with licenses, pricing models and trade-offs.",
    title: "Checkly alternatives for Playwright and synthetic monitoring",
    intro:
      "Checkly runs API and Playwright browser checks from a hosted location network and bills browser checks per run. Teams look elsewhere when they need load testing in the same tool, want a different pricing model, or want open source. These are the main options.",
    criteria: [
      "Does it run your existing Playwright tests, or does it need its own script format?",
      "Is it hosted for you, and under what license?",
      "How is browser time billed: per run, per minute or per execution?",
      "Where do checks run, and how often can they run?",
      "Are status pages, load testing and incident tooling included or separate?",
    ],
    options: [
      supercheck("Teams that want Playwright monitoring, k6 load tests and status pages in one hosted, open-source tool"),
      {
        name: "OneUptime",
        href: "/compare/oneuptime",
        summary: "An open-source observability platform with uptime and Playwright-based synthetic monitors, status pages, incidents and on-call.",
        // https://github.com/OneUptime/oneuptime/blob/master/LICENSE (ee/ is under ee/LICENSE)
        license: "Apache-2.0, except the ee/ directory",
        selfHost: "Yes, the Community Edition",
        // Plans: https://oneuptime.com/pricing
        hosted: "OneUptime Cloud has a free plan and paid plans from $22 a user a month; active monitors cost from $1 each a month",
        checks: "Uptime and API monitors, and synthetic monitors in Chromium and Firefox every 5 minutes or longer",
        bestFor: "Teams that want on-call, logs and telemetry in the same open-source product",
        limits: "A synthetic script is a function body with a ready-made page object, not a Playwright Test file, so existing tests need rewriting",
        source: "https://oneuptime.com/docs/en/monitor/synthetic-monitor",
      },
      {
        name: "Elastic Synthetics",
        href: "https://www.elastic.co/docs/solutions/observability/synthetics/write-synthetic-test",
        summary: "Synthetic monitors inside Elastic Observability, written as journeys and steps that use Playwright syntax.",
        // https://github.com/elastic/synthetics/blob/main/LICENSE
        license: "The @elastic/synthetics test library is MIT",
        selfHost: "Private locations run browser monitors on your own Elastic Agent",
        // https://www.elastic.co/pricing/serverless-observability
        hosted: "On Elastic Cloud Serverless, $0.0123 per browser test run with an Observability Complete project",
        checks: "Browser journeys in Chromium, plus HTTP, TCP and ICMP checks",
        bestFor: "Teams that already keep logs, metrics and traces in Elastic",
        limits: "Tests are journey files, not Playwright Test files. Videos and Playwright's screenshot assertions are not supported",
        source: "https://www.elastic.co/docs/solutions/observability/synthetics/write-synthetic-test",
      },
      {
        name: "Amazon CloudWatch Synthetics",
        href: "https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Synthetics_Canaries.html",
        summary: "Scheduled scripts, called canaries, that run as Lambda functions in your AWS account, with a Playwright runtime for Node.js.",
        license: "Commercial",
        selfHost: "Runs in your AWS account",
        // https://aws.amazon.com/cloudwatch/pricing/ and the AWS price list for AmazonCloudWatch in us-east-1
        hosted: "100 canary runs a month in the free tier, then $0.0012 a run in US East (N. Virginia), plus the Lambda and other AWS usage behind each run",
        checks: "Browser and API canaries, up to once a minute",
        bestFor: "Teams on AWS who want checks beside their CloudWatch alarms",
        limits: "A canary exports a handler function that launches the browser through an AWS library, so a Playwright Test file needs changes. Alerts, incidents and status pages are other AWS services or tools",
        source: "https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Synthetics_Canaries.html",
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
        limits: "No uptime history, status pages or incident records. GitHub Actions runs a schedule every 5 minutes at most, and can delay or drop runs at busy times",
        source: "https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule",
      },
    ],
    faq: [
      {
        question: "Is there an open-source Checkly alternative?",
        answer:
          "Yes. Supercheck is open source (the server is AGPL-3.0) and runs Playwright tests as scheduled monitors, with k6 load tests and status pages. OneUptime is Apache-2.0 outside its ee/ directory and also has Playwright-based synthetic monitors, with its own script format. Grafana's synthetic monitoring agent is Apache-2.0, though the service around it is Grafana Cloud.",
      },
      {
        question: "Which Checkly alternatives run existing Playwright tests?",
        answer:
          "Supercheck runs Playwright Test files that import from @playwright/test, and so does a scheduled CI pipeline. OneUptime, Elastic Synthetics and Amazon CloudWatch Synthetics use Playwright inside their own script formats, so a test needs changes first. Grafana Cloud browser checks use k6 browser, which is a different API. Better Stack lists Playwright checks on its pricing page; check its docs for the script format.",
      },
      {
        question: "Can I run Playwright monitoring myself instead of paying for Checkly?",
        answer:
          "Yes. A scheduled GitHub Actions workflow can run your suite every 5 minutes at most. GitHub documents that scheduled runs can be delayed or dropped at busy times, and that schedules in a public repository stop after 60 days without activity. You add the alerts, history and status page yourself.",
      },
    ],
  },
  {
    slug: "uptime-kuma",
    name: "Uptime Kuma",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Uptime Kuma alternatives, incl. hosted",
    metaDescription:
      "Uptime Kuma alternatives compared: open-source and hosted uptime monitoring with status pages, including tools that add Playwright browser checks.",
    title: "Uptime Kuma alternatives for uptime monitoring and status pages",
    intro:
      "Uptime Kuma is a popular MIT-licensed, self-hosted monitor with many check types, 20-second intervals and status pages. Teams look for alternatives when they want a hosted service with no server to run, browser checks of full user journeys, configuration as code, or incident tooling. These are the main options.",
    criteria: [
      "Do you want a hosted service, so there is no server to maintain?",
      "Which checks you need: HTTP and TCP only, or real browser journeys too",
      "Whether monitors live in a config file in your repository",
      "Status pages with subscribers and custom domains",
      "What happens after an alert: incidents, investigation, updates to users",
    ],
    options: [
      supercheck("Teams that have outgrown uptime-only checks and want Playwright journeys, incidents and status pages, with no server to run"),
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
          "Its beta Browser Engine monitor loads a page in Chromium, but it does not run Playwright test scripts. Supercheck runs Playwright tests as synthetic monitors on Supercheck Cloud, so you can check a login or checkout flow with no server to run.",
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
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    name: "Better Stack",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Better Stack alternatives, incl. open source",
    metaDescription:
      "Better Stack alternatives for uptime monitoring, status pages and Playwright checks, including hosted and open-source tools, with trade-offs.",
    title: "Better Stack alternatives for uptime monitoring and status pages",
    intro:
      "Better Stack bundles uptime monitoring, on-call, status pages and logs as one hosted service, with Playwright checks billed by the minute. Teams look elsewhere when they want open source, keep tests in their repository, or split the tools differently. These are the main options.",
    criteria: [
      "Hosted, open source, or both?",
      "Do you need on-call with phone and SMS alerts, or only alerts to chat and email?",
      "How are browser checks billed: per minute, per run or per plan?",
      "How many status pages are included, and can they use your domain?",
      "Do Playwright checks use your existing tests?",
    ],
    options: [
      supercheck("Teams that want Playwright monitors, k6 load tests, incidents and status pages in one hosted, open-source tool"),
      {
        name: "Checkly",
        href: "/compare/checkly",
        summary: "Hosted API and Playwright browser checks, managed as code with a CLI.",
        // CLI licence: https://github.com/checkly/checkly-cli/blob/main/LICENSE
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
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    name: "Datadog Synthetics",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Datadog Synthetics alternatives",
    metaDescription:
      "Datadog Synthetic Monitoring alternatives for browser and API checks, including hosted and open-source options, with pricing models and trade-offs.",
    title: "Datadog Synthetics alternatives for browser and API monitoring",
    intro:
      "Datadog Synthetic Monitoring is part of the Datadog platform and bills browser and API tests per run. Teams look elsewhere when they do not need the full platform, prefer a plan with usage included, or want open source. These are the main options.",
    criteria: [
      "Do you need the checks inside an observability platform, or standalone?",
      "Is it hosted for you, and under what license?",
      "How are tests billed: per run, per minute or per plan?",
      "Does it run your own Playwright scripts?",
      "Are status pages and incident tooling included?",
    ],
    options: [
      supercheck("Teams that want Playwright monitoring, k6 load tests and status pages in one hosted, open-source tool"),
      {
        name: "Checkly",
        href: "/compare/checkly",
        summary: "Hosted API and Playwright browser checks, managed as code with a CLI.",
        // CLI licence: https://github.com/checkly/checkly-cli/blob/main/LICENSE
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
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    name: "UptimeRobot",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "UptimeRobot alternatives",
    metaDescription:
      "UptimeRobot alternatives for uptime monitoring and status pages, including open-source tools and options with Playwright browser checks.",
    title: "UptimeRobot alternatives for uptime monitoring and status pages",
    intro:
      "UptimeRobot is a hosted uptime service with a free plan, many simple monitor types and status pages. Teams look elsewhere when they want to check full browser journeys, keep monitors in a repository, or use open source. These are the main options.",
    criteria: [
      "Hosted, open source, or both?",
      "Which checks you need: HTTP and ping only, or real browser journeys too",
      "How short the check interval must be",
      "How many status pages you need, and whether subscribers can sign up",
      "What happens after an alert: incidents, investigation, updates to users",
    ],
    options: [
      supercheck("Teams that have outgrown uptime-only checks and want Playwright journeys, incidents and status pages in one hosted tool"),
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
          "Yes. Uptime Kuma is MIT-licensed and self-hosted, with HTTP, TCP, ping and DNS monitors and status pages. Supercheck Cloud adds Playwright browser monitors, k6 load tests and incidents with no server to run.",
      },
      {
        question: "Does UptimeRobot run browser checks?",
        answer:
          "Its pricing page lists HTTP(S), keyword, ping, port, API, UDP, DNS, SSL, domain expiry and heartbeat monitors, and no browser or Playwright monitor. Supercheck runs Playwright tests as monitors, so you can check a login or checkout flow.",
      },
    ],
  },
  {
    slug: "statuspage",
    name: "Atlassian Statuspage",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Atlassian Statuspage alternatives",
    metaDescription:
      "Atlassian Statuspage alternatives for public status pages, including open-source options and tools that also run the checks behind the page.",
    title: "Atlassian Statuspage alternatives for public status pages",
    intro:
      "Atlassian Statuspage hosts status pages and notifies subscribers, priced by subscriber count from a free plan up to $1,499 a month. It does not run checks itself. Teams look elsewhere when they want the page updated by their own monitors, need more subscribers for less, or want open source. These are the main options.",
    criteria: [
      "Do you want the monitors that drive the page in the same tool?",
      "How many subscribers you need, and over which channels: email, SMS, webhooks",
      "Whether you need your own domain on the page",
      "Hosted, open source, or both?",
      "Private pages for internal audiences",
    ],
    options: [
      supercheck("Teams that want status pages updated from their own uptime and Playwright monitors and incidents, in one hosted tool"),
      {
        name: "Atlassian Statuspage",
        href: "https://www.atlassian.com/software/statuspage",
        summary: "A hosted status page service with subscriber notifications, from the maker of Jira.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free with 100 subscribers; Hobby $29, Startup $99, Business $399 and Enterprise $1,499 a month for 250 to 25,000 subscribers. Private pages from $79 a month",
        checks: "None; it shows status that you or your tools send to it",
        bestFor: "Teams on Atlassian tools that want a widely recognised status page",
        limits: "Custom domain from Hobby; SMS and webhook notifications from Startup",
        source: "https://www.atlassian.com/software/statuspage/pricing",
      },
      {
        name: "Instatus",
        href: "https://instatus.com/",
        summary: "Hosted status pages with built-in monitors, on-call and incident updates.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free plan with 1 public page, 200 subscribers and 15 monitors every 2 minutes; Pro $20 a month ($15 on yearly billing) with your own domain, 5,000 subscribers and 50 monitors every 30 seconds; Business $300",
        checks: "Website, API and service monitors",
        bestFor: "Teams that want a status page with simple monitors and a low starting price",
        limits: "Your own domain needs Pro; private pages are an add-on on Pro",
        source: "https://instatus.com/pricing",
      },
      {
        name: "Better Stack",
        href: "/alternatives/better-stack",
        summary: "Uptime monitoring, on-call, status pages and logs in one hosted service.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free tier with 10 monitors and 1 status page; Playwright minutes at $1 per 100",
        checks: "Uptime and heartbeat monitors and Playwright checks, up to every 30 seconds",
        bestFor: "Teams that want uptime, on-call and status pages from one vendor",
        limits: "Extra status pages and responder licenses are billed separately",
        source: "https://betterstack.com/pricing",
      },
      {
        name: "UptimeRobot",
        href: "/alternatives/uptimerobot",
        summary: "A hosted uptime monitor with many status pages on its paid plans.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free plan with 50 monitors and 1 status page; Solo from $12 a month on annual billing with 3 pages on your own domain; Team from $39 with 100 white-label pages",
        checks: "HTTP(S), keyword, ping, port, API, UDP, DNS, SSL, domain expiry and heartbeat",
        bestFor: "Teams that need many status pages backed by simple uptime checks",
        limits: "No browser checks listed",
        source: "https://uptimerobot.com/pricing/",
      },
      {
        name: "OpenStatus",
        href: "https://www.openstatus.dev/",
        summary: "Open-source status pages and uptime monitoring, also offered as a hosted service with multi-region checks.",
        license: "AGPL-3.0",
        selfHost: "The code is open source",
        hosted: "Free Hobby plan with 1 monitor at 10-minute intervals; Starter $30 a month with 20 monitors at 1 minute",
        checks: "Uptime monitoring from several regions",
        bestFor: "Teams whose main need is an open-source status page with uptime checks",
        limits: "White-label and SSO are paid add-ons on the hosted plans",
        source: "https://www.openstatus.dev/pricing",
      },
    ],
    faq: [
      {
        question: "Does Atlassian Statuspage monitor my services?",
        answer:
          "No. Its plans are priced by subscribers, team members and pages, and it shows the status you or your monitoring tools send to it. Supercheck, Instatus, Better Stack and UptimeRobot run the checks and the status page together.",
      },
      {
        question: "Is there a self-hosted Statuspage alternative?",
        answer:
          "Yes. OpenStatus is open source and can run on your own server. On Supercheck Cloud, status page components link to monitors and incidents, and people can subscribe for updates.",
      },
    ],
  },
  {
    slug: "pingdom",
    guide: { href: "/blog/playwright-synthetic-monitoring", label: "Read the Playwright synthetic monitoring guide" },
    name: "Pingdom",
    asOf: COMPETITOR_AS_OF,
    metaTitle: "Pingdom alternatives, incl. open source",
    metaDescription:
      "Pingdom alternatives for uptime and transaction monitoring, including open-source tools, Playwright browser checks and free plans.",
    title: "Pingdom alternatives for uptime and transaction monitoring",
    intro:
      "Pingdom, from SolarWinds, monitors uptime from over 100 locations and adds transaction checks, page speed, real user monitoring and public status pages. It offers a 30-day trial and no free plan. Teams look elsewhere when they want a free plan, want transaction checks written as Playwright tests, or want open source. These are the main options.",
    criteria: [
      "Do your transaction checks need to be code you can review, such as Playwright tests?",
      "Hosted, open source, or both?",
      "How short the check interval must be, and from how many locations",
      "Whether a free plan matters",
      "Status pages and incidents in the same tool",
    ],
    options: [
      supercheck("Teams that want transaction checks as Playwright tests, plus uptime monitors, incidents and status pages, in one hosted tool"),
      {
        name: "Pingdom",
        href: "https://www.pingdom.com/",
        summary: "Hosted uptime, transaction and page speed monitoring with real user monitoring and public status pages.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "30-day free trial; plans sized by uptime checks, advanced checks, SMS alerts and pageviews",
        checks: "Uptime from over 100 locations, transactions such as login and checkout, page speed and real user monitoring",
        bestFor: "Teams that want uptime and real user monitoring from one long-established vendor",
        limits: "No free plan; transaction checks come from a separate, smaller allowance of advanced checks",
        source: "https://www.pingdom.com/pricing/",
      },
      {
        name: "UptimeRobot",
        href: "/alternatives/uptimerobot",
        summary: "A hosted uptime monitor with a large free plan and status pages.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free plan with 50 monitors at 5 minutes; Solo from $12, Team from $39 and Scale from $79 a month on annual billing",
        checks: "HTTP(S), keyword, ping, port, API, UDP, DNS, SSL, domain expiry and heartbeat, down to 15 seconds on Scale",
        bestFor: "Teams that need uptime checks on a budget",
        limits: "No browser or transaction checks listed",
        source: "https://uptimerobot.com/pricing/",
      },
      {
        name: "StatusCake",
        href: "https://www.statuscake.com/",
        summary: "Hosted uptime, page speed, SSL, domain and server monitoring.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free plan with 10 uptime monitors at 5 minutes; Superior $24.49 and Business $79.99 a month on monthly billing, less on annual",
        checks: "Uptime, page speed, SSL, domain and server monitors, down to 30 seconds on Business",
        bestFor: "Teams that want uptime and page speed checks with a free plan",
        limits: "No browser or transaction checks listed on its pricing page",
        source: "https://www.statuscake.com/pricing/",
      },
      {
        name: "Better Stack",
        href: "/alternatives/better-stack",
        summary: "Uptime monitoring, on-call, status pages and logs in one hosted service.",
        license: "Commercial",
        selfHost: "No self-hosted edition listed",
        hosted: "Free tier with 10 monitors and 1 status page; Playwright minutes at $1 per 100",
        checks: "Uptime and heartbeat monitors and Playwright checks, up to every 30 seconds",
        bestFor: "Teams that want uptime, on-call and status pages from one vendor",
        limits: "Extra status pages and responder licenses are billed separately",
        source: "https://betterstack.com/pricing",
      },
      {
        name: "Uptime Kuma",
        href: "/alternatives/uptime-kuma",
        summary: "A self-hosted monitor with a web UI, many check types and status pages.",
        license: "MIT",
        selfHost: "Yes, with Docker or Node.js",
        hosted: "None listed in the project README",
        checks: "HTTP(s), keyword, JSON query, TCP, ping, DNS, WebSocket, push and Docker containers, at 20-second intervals",
        bestFor: "Simple self-hosted uptime checks",
        limits: "Its beta Browser Engine monitor loads a page in Chromium; it does not run Playwright test scripts",
        source: "https://github.com/louislam/uptime-kuma",
      },
    ],
    faq: [
      {
        question: "Is there a free Pingdom alternative?",
        answer:
          `Yes. UptimeRobot, StatusCake and Better Stack have free plans for uptime checks. Supercheck Cloud has a Free plan with up to ${catalog.free.limits.maxMonitors} uptime monitors and starts with a ${catalog.trial.durationDays}-day free trial with no card required. Uptime Kuma is free to self-host, and Pingdom itself offers a 30-day trial.`,
      },
      {
        question: "Which Pingdom alternative handles transaction checks like login and checkout?",
        answer:
          "Supercheck runs Playwright tests as monitors, so a login or checkout flow is a test you can review and run in CI too. Better Stack also runs Playwright checks. UptimeRobot and StatusCake list no browser or transaction checks.",
      },
    ],
  },
];

export const getAlternative = (slug: string) => alternatives.find((a) => a.slug === slug);
