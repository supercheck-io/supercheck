// Product pages under /product. Every claim here must match a docs page linked
// from the same block. Cloud browser, Playwright and k6
// execution runs in Europe, so nothing here promises multi-region browser checks.
import type { SolutionStep, SolutionVisual } from "./solutions";

export interface Product {
  slug: string;
  name: string;
  eyebrow: string;
  metaTitle: string;
  metaDescription: string;
  title: string;
  intro: string;
  guide: { href: string; label: string };
  /** In-depth blog guides linked near the end of the page. */
  articles?: { href: string; label: string }[];
  capabilities: { title: string; body: string }[];
  steps: SolutionStep[];
  faq: { question: string; answer: string }[];
  closing: { title: string; body: string };
}

const shot = (name: string, alt: string): SolutionVisual => ({
  kind: "image",
  src: `/screenshots/site/${name}.webp`,
  alt,
});

export const products: Product[] = [
  {
    slug: "uptime-monitoring",
    name: "Uptime monitoring",
    eyebrow: "Uptime monitoring",
    metaTitle: "Open-source uptime monitoring",
    metaDescription:
      "Check HTTP endpoints, websites, SSL certificates, hosts and ports on a schedule, and send alerts to Slack, Teams, email and more.",
    title: "Know when a site, API or port stops responding",
    intro:
      "Run HTTP, website, ping and port monitors on a schedule with check intervals down to one minute on paid plans. Alerts go to the channels your team already uses, and each monitor keeps its response time and uptime history.",
    guide: { href: "/docs/app/monitor", label: "Read the monitor guide" },
    capabilities: [
      {
        title: "Seven lightweight check types",
        body: "HTTP monitors check status codes, headers, authentication and response keywords. Website monitors add SSL certificate tracking. Ping monitors test TCP reachability on ports 443 and 80, and port monitors test TCP or UDP ports. MCP monitors check a remote MCP server, AI endpoint monitors check an OpenAI-compatible chat API, and heartbeat monitors alert when a scheduled job stops pinging.",
      },
      {
        title: "Thresholds that limit noise",
        body: "Set how many consecutive failures trigger an alert and how many healthy checks confirm recovery. Failure and recovery thresholds each accept 1 to 5.",
      },
      {
        title: "History you can read at a glance",
        body: "Each monitor shows uptime, average response time and P95 response time over the last 24 hours, 7 days or 30 days, plus availability and response time charts and a paginated results table. Heartbeat monitors show 24-hour and 30-day uptime and their pings.",
      },
    ],
    steps: [
      {
        title: "Pick a check type and an interval",
        body: "Choose the monitor type that matches what you run, point it at an endpoint or host, and set how often it checks.",
        bullets: [
          "HTTP: methods, custom headers, Basic or Bearer auth, expected status and keyword validation",
          "Website: expected status and SSL certificate expiry",
          "Ping: TCP reachability on port 443 or 80, not ICMP",
          "Port: TCP or UDP. A UDP check sends a packet and does not confirm the application replied",
        ],
        href: "/docs/app/monitor#monitor-types",
        linkLabel: "Monitor types",
        visual: shot("create-http-monitor", "HTTP monitor form with target URL, check interval, method and expected status codes"),
      },
      {
        title: "Send alerts where your team already works",
        body: "Configure a notification channel, send a test message, then attach it to a monitor with the thresholds you want.",
        bullets: [
          "Email, Slack, Discord, Telegram, Microsoft Teams and webhook channels, including paging presets for PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io",
          "Optional alert on recovery",
          "SSL expiration warnings on website monitors, at most once every 24 hours",
        ],
        href: "/docs/app/communicate/alerts",
        linkLabel: "Alerts guide",
        visual: shot("notification-channels", "Notification channels list in Supercheck"),
      },
      {
        title: "See every monitor in one list",
        body: "The monitor list shows current status for every check. Open a monitor for its metrics, charts and recent results, or pause it during maintenance.",
        bullets: [
          "Status: Up, Down, Paused, Pending, Maintenance or Error",
          "Run AI Analyze on a monitor for a health summary and suggested causes",
          "Publish the result on a status page for your users",
        ],
        href: "/docs/app/monitor#monitor-details-page",
        linkLabel: "Monitor details",
        visual: shot("monitors-list", "Monitors list with status for each check"),
      },
    ],
    faq: [
      {
        question: "How often can a monitor check?",
        answer:
          "Check intervals go down to one minute. Synthetic monitors, which run Playwright tests, have a five-minute minimum.",
      },
      {
        question: "Does the ping monitor use ICMP?",
        answer:
          "No. Ping monitors open a TCP connection on port 443 or 80. A refused connection still counts as up, because the host answered. The check fails when neither port answers.",
      },
      {
        question: "Which alert channels are supported?",
        answer: "Email, Slack, Discord, Telegram, Microsoft Teams, webhooks and paging service presets such as PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io.",
      },
      {
        question: "Does AI Analyze need extra setup?",
        answer: "No. It works on Supercheck Cloud out of the box and uses AI credits from your plan.",
      },
    ],
    closing: {
      title: "Add your first monitor",
      body: "Start a free trial to see monitors, results and alerts on your own services.",
    },
  },
  {
    slug: "synthetic-monitoring",
    name: "Synthetic monitoring",
    eyebrow: "Synthetic monitoring",
    metaTitle: "Open-source synthetic monitoring with Playwright",
    metaDescription:
      "Run Playwright browser tests against production on a schedule, with reports, traces and alerts when a user journey fails.",
    title: "Run your Playwright tests against production on a schedule",
    intro:
      "Write or record a Playwright test, attach it to a synthetic monitor and let Supercheck run it on an interval. When a journey such as login or checkout breaks, you get an alert and a report with the failing step.",
    guide: { href: "/docs/app/monitor#synthetic-monitor", label: "Read the synthetic monitor guide" },
    articles: [
      { href: "/blog/playwright-synthetic-monitoring", label: "Playwright synthetic monitoring guide" },
      { href: "/blog/monitor-a-login-flow-with-playwright", label: "Monitor a login flow" },
      { href: "/blog/migrate-from-checkly", label: "Migrate from Checkly" },
      { href: "/alternatives/checkly", label: "Checkly alternatives" },
    ],
    capabilities: [
      {
        title: "The same tests you run in CI",
        body: "A synthetic monitor runs a saved Playwright test, so one script can be used in a job, from the CLI and as a production check.",
      },
      {
        title: "Reports for failed checks",
        body: "A failed synthetic check links to a report with the error, expected and received values, a step timeline and a trace viewer with video, screenshots and network logs.",
      },
      {
        title: "Author in the browser or record a flow",
        body: "Write tests in the Playground, or record a flow with the Supercheck Recorder extension for Chrome and Edge and save it as a Playwright test.",
      },
    ],
    steps: [
      {
        title: "Create the test",
        body: "Open the Playground, write or record a Playwright test, run it and save it to your project.",
        bullets: [
          "Run the test in the Playground before you save it",
          "Recorder extension for Chrome and Edge",
          "AI Create and AI Fix suggest changes that you review before applying",
        ],
        href: "/docs/app/automate/playground",
        linkLabel: "Playground guide",
        visual: shot("playground-editor", "Playwright test open in the Supercheck Playground"),
      },
      {
        title: "Attach it to a synthetic monitor",
        body: "Create a synthetic monitor, select the saved test and choose an interval. The minimum is five minutes. Set the interval longer than the test takes so runs do not overlap.",
        bullets: [
          "Choose notification channels and failure and recovery thresholds",
          "Pause the monitor during planned maintenance",
        ],
        href: "/docs/app/monitor#synthetic-monitor",
        linkLabel: "Synthetic monitors",
        visual: shot("create-synthetic-monitor", "Create synthetic monitor form"),
      },
      {
        title: "Open the report when it fails",
        body: "From the monitor's recent results, open the report for a failed check to see which step failed and why.",
        bullets: [
          "Test summary with browser and duration",
          "Assertion errors with a stack trace",
          "Trace viewer with video, screenshots and network logs",
          "Copy prompt copies the error details for AI-assisted debugging",
        ],
        href: "/docs/app/monitor#monitor-reports",
        linkLabel: "Monitor reports",
      },
    ],
    faq: [
      {
        question: "How often can a synthetic monitor run?",
        answer:
          "The minimum interval is five minutes. Set it longer than your test takes, for example five minutes or more for a two-minute test.",
      },
      {
        question: "Can I check from several regions?",
        answer:
          "Not yet. Supercheck Cloud runs browser, Playwright and k6 execution in Europe.",
      },
      {
        question: "Does it work with tests I already have?",
        answer:
          "Monitors run Playwright tests saved in your Supercheck project. The CLI can pull a project into a config file and test scripts in your repository, and deploy changes back.",
      },
      {
        question: "What happens when a check fails?",
        answer:
          "The result is recorded, alerts follow your thresholds, and a report is generated with the error, steps and trace.",
      },
    ],
    closing: {
      title: "Watch a user journey run on a schedule",
      body: "Start a free trial to see synthetic monitors and reports on your own services.",
    },
  },
  {
    slug: "on-call",
    name: "On-call",
    eyebrow: "On-call",
    metaTitle: "Open-source on-call scheduling and escalation",
    metaDescription:
      "Rotate who is on call, page the next person when nobody acknowledges, and share one schedule across projects. Built into Supercheck monitoring.",
    title: "The right person is paged, then the next",
    intro:
      "Decide who is on call, how long to wait for an answer and who comes next. When a monitor or job opens an incident, Supercheck pages the person on call and escalates until someone acknowledges.",
    guide: { href: "/docs/app/investigate/on-call", label: "Read the on-call guide" },
    capabilities: [
      {
        title: "Schedules that rotate",
        body: "People take turns every day or every week. Add cover for a holiday without changing the rotation, and use one schedule in many projects.",
      },
      {
        title: "Escalation until someone acknowledges",
        body: "Add up to 5 steps, each with its own wait. After the last step they can repeat, and then the project admins are paged.",
      },
      {
        title: "Fewer pages for one outage",
        body: "When more incidents open in one project within two minutes, the later ones arrive in one email. A more severe incident still gets its own page.",
      },
    ],
    steps: [
      {
        title: "Set it up with one short form",
        body: "Add who takes turns, when the turn changes and how long to wait for an answer. Supercheck creates the schedule and an escalation policy for the whole project.",
        bullets: [
          "Pages the person on call, then the next person in turn, then the project admins",
          "Send a test page to check that it arrives",
          "Organization owners and admins set it up",
        ],
        href: "/docs/app/investigate/on-call#set-up-on-call",
        linkLabel: "Set up on-call",
      },
      {
        title: "Decide what pages someone",
        body: "Give a service its own policy, or use one for the whole project, and choose the severities that page.",
        bullets: [
          "SEV1 and SEV2 page at first, and you can change it",
          "A step can page a schedule, a person or a notification channel",
          "Each incident shows who was paged, who is next and when",
        ],
        href: "/docs/app/investigate/on-call#advanced-settings",
        linkLabel: "Schedules and policies",
      },
      {
        title: "Acknowledge, pass on or keep going",
        body: "Acknowledge the incident and paging stops. If you cannot take it, pass it to someone else or page the next step at once.",
        bullets: [
          "Supercheck asks if you are still working when the incident stays open",
          "If nobody answers that, paging starts again",
          "A new outage on the same check pages whoever is on call now",
        ],
        href: "/docs/app/investigate/on-call#when-you-are-paged",
        linkLabel: "When you are paged",
      },
    ],
    faq: [
      {
        question: "How are people paged?",
        answer:
          "By email. An escalation step can also page a notification channel such as Slack or Microsoft Teams.",
      },
      {
        question: "Is there a mobile app?",
        answer: "An iPhone and Android app is coming soon. Until then, pages reach people by email, and in the chat channels you add to a policy.",
      },
      {
        question: "How many schedules can I have?",
        answer:
          "The trial and Plus include one schedule and one escalation policy. Pro includes up to 50 schedules, and up to 50 policies in each project.",
      },
      {
        question: "Can I keep my current on-call tool?",
        answer:
          "Yes. Webhook presets page through PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io.",
      },
    ],
    closing: {
      title: "Put someone on call",
      body: "Start a free trial, add your team and send a test page.",
    },
  },
  {
    slug: "ai-sre",
    name: "AI SRE",
    eyebrow: "AI SRE",
    metaTitle: "Open-source AI SRE for incident investigation",
    metaDescription:
      "Failing monitors and jobs open incidents automatically. Run a read-only AI investigation over monitor, test and integration evidence, with cited findings.",
    title: "Investigations that cite their evidence",
    intro:
      "When a monitor or job fails, Supercheck opens an incident and resolves it when the check recovers. Run a read-only AI investigation over stored results, test artifacts and the integrations you enable. Findings link to evidence, and missing data is reported as a gap.",
    guide: { href: "/docs/app/investigate", label: "Read the investigate guide" },
    capabilities: [
      {
        title: "Read-only by design",
        body: "Supercheck recommends checks and fixes. It does not change your infrastructure. A full investigation starts when you select Run investigation, or by itself for new SEV1 and SEV2 incidents if a project admin turns that on.",
      },
      {
        title: "Cited findings",
        body: "Reports rate their confidence and mark each hypothesis as validated, ruled out or inconclusive. If the evidence cannot determine a cause, the report states the gap.",
      },
      {
        title: "Evidence from where you already look",
        body: "It reads stored monitor results, synthetic test artifacts, run logs and status page states, and optional read-only integrations such as Prometheus, Grafana, Loki, Kubernetes, Sentry and GitHub.",
      },
    ],
    steps: [
      {
        title: "Incidents open from alerts",
        body: "A failing monitor or job opens one incident, later failures join it, and recovery resolves it unless someone acknowledged it. You can also create an incident from scratch. Opening an incident does not start an investigation.",
        bullets: [
          "Filter the queue by severity SEV1 to SEV4",
          "Link the incident to a service in the catalog",
          "Trends show volume and mean time to resolution for the last 30 days",
        ],
        href: "/docs/app/investigate/incidents",
        linkLabel: "Incident guide",
        visual: shot("incident-workspace-overview", "Incident workspace overview in Supercheck"),
      },
      {
        title: "Run the investigation and review the report",
        body: "The investigation reads stored evidence and, if you turn on live sources, queries your integrations.",
        bullets: [
          "What changed, blast radius, strongest signals and likely cause",
          "Evidence gaps and next safe checks",
          "Save the report or download an evidence brief as Markdown",
        ],
        href: "/docs/app/investigate/incidents#ai-summary",
        linkLabel: "Investigation report",
      },
      {
        title: "Ask follow-up questions in Copilot",
        body: "Copilot answers operational questions in general chat or inside an incident, using saved evidence and, when Live sources is on, fresh integration data.",
        bullets: [
          "Incident chat keeps the incident's evidence in context",
          "Chat history is private to you within the organization and project",
          "Copilot cannot change your systems or apply a fix",
        ],
        href: "/docs/app/investigate/copilot",
        linkLabel: "Copilot guide",
        visual: shot("sre-copilot-chat", "Copilot chat with Live sources, chat history and suggested prompts"),
      },
      {
        title: "Connect read-only sources",
        body: "Add them under Organization, Integrations. Use a Private Agent for APIs that are reachable only inside your network.",
        bullets: [
          "Prometheus, Grafana, AWS CloudWatch, Datadog, Loki and Elasticsearch / OpenSearch",
          "Grafana Tempo, Kubernetes, Sentry, GitHub, GitLab and PagerDuty",
          "Credentials and raw integration responses are excluded from saved reports",
        ],
        href: "/docs/app/investigate/connectors",
        linkLabel: "Integrations",
        visual: shot("sre-add-connector-dialog", "Add integration dialog with integration type, execution mode, read-only credential and service scope"),
      },
    ],
    faq: [
      {
        question: "Does AI SRE change my systems?",
        answer:
          "No. It is read-only. You apply fixes with your own tools, then re-run tests and review monitors to confirm recovery.",
      },
      {
        question: "Do I need integrations?",
        answer:
          "No. They are optional. You can start with the evidence Supercheck already stores from its own monitors, tests and runs.",
      },
      {
        question: "Does it watch videos or read screenshots?",
        answer:
          "No. The agent reads bounded text evidence and artifact references. Open screenshots and videos yourself from the run or monitor.",
      },
      {
        question: "Which AI provider does it use?",
        answer:
          "Supercheck Cloud provides the model. Full investigations use investigation units from your plan; AI triage, chat and evidence briefs do not.",
      },
      {
        question: "Who can run investigations?",
        answer:
          "Org Owners, Org Admins and Project Admins can run investigations and use live sources. Project Editors can investigate stored evidence. Project Viewers can view incidents.",
      },
    ],
    closing: {
      title: "See an investigation end to end",
      body: "Start a free trial to investigate incidents and evidence on your own services.",
    },
  },
  {
    slug: "status-pages",
    name: "Status pages",
    eyebrow: "Status pages",
    metaTitle: "Open-source status pages",
    metaDescription:
      "Publish a status page with components linked to monitors, incident updates, scheduled maintenance and subscriber notifications.",
    title: "Keep users informed while you fix the problem",
    intro:
      "Publish a page that shows component status from your monitors, posts incident and maintenance updates, and notifies subscribers by email, Slack, webhook, RSS and iCal.",
    guide: { href: "/docs/app/communicate/status-pages", label: "Read the status pages guide" },
    capabilities: [
      {
        title: "Status from your monitors",
        body: "Link monitors to a component and pick an aggregation method: worst, best, majority vote or weighted average. The page shows check-based 90-day uptime for each public component.",
      },
      {
        title: "Incidents and maintenance",
        body: "Post incidents with a timeline of updates, or schedule maintenance with a start and end. Monitor alerts are suppressed during a maintenance window, while checks still run.",
      },
      {
        title: "Your domain and your branding",
        body: "Choose the page's address or use a verified custom subdomain, add a logo, favicon and status colors, and show the page in one of 24 languages.",
      },
    ],
    steps: [
      {
        title: "Create the page and add components",
        body: "Create a draft, add at least one public component and link the monitors that decide its status.",
        bullets: [
          "Component status is manual until you link a monitor",
          "Optional automatic outage and recovery incidents, off by default",
          "Internal services can be linked without publishing their details",
        ],
        href: "/docs/app/communicate/status-pages#components",
        linkLabel: "Components",
        visual: shot("status-page-components", "Status page components with their status and linked monitors"),
      },
      {
        title: "Publish and share",
        body: "Publish the page and share its URL. Visitors see the status banner, component uptime and incident history without signing in.",
        bullets: [
          "Custom domain through a CNAME and TXT record",
          "SVG status badge you can embed",
          "Unpublish returns the page to draft and keeps components, incidents and subscribers",
        ],
        href: "/docs/app/communicate/status-pages#create-and-publish",
        linkLabel: "Create and publish",
        visual: shot("status-page-public", "Public Supercheck status page"),
      },
      {
        title: "Post updates and notify subscribers",
        body: "Create a status update, choose the affected components and post progress as the status moves from Investigating to Resolved.",
        bullets: [
          "Subscribers by email, Slack and webhook, plus RSS and iCal feeds",
          "Webhook deliveries are signed with HMAC-SHA256",
          "Link a private incident without publishing its investigation notes",
        ],
        href: "/docs/app/communicate/status-pages#subscribers",
        linkLabel: "Subscribers",
        visual: shot("status-page-create-incident", "New status update dialog with status, impact, affected components and Notify subscribers"),
      },
    ],
    faq: [
      {
        question: "Can visitors subscribe to updates?",
        answer:
          "Yes. Visitors can subscribe by email, Slack or webhook, and can follow the whole page or specific components. RSS and iCal feeds are available when enabled.",
      },
      {
        question: "Can I use my own domain?",
        answer:
          "Yes, as a subdomain such as status.example.net. Apex domains are not supported. Supercheck issues the HTTPS certificate.",
      },
      {
        question: "Is uptime a time-weighted SLA?",
        answer:
          "For components with linked monitors, uptime is successful checks divided by total checks over the last 90 UTC days, and days without checks show no data. Components without monitors count the time in each status instead: Major Outage counts fully and Partial Outage 30%, in the page's time zone.",
      },
      {
        question: "Are my internal investigation notes published?",
        answer:
          "No. A linked internal incident stays private. Only the public title and message you write are published.",
      },
    ],
    closing: {
      title: "Publish a status page",
      body: "Start a free trial to publish a status page with your own incidents.",
    },
  },
];

export const getProduct = (slug: string) => products.find((product) => product.slug === slug);
