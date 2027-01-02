<h1><img src="./supercheck-logo.png" alt="Supercheck logo" width="40" height="40" align="top"> Supercheck</h1>

**Open-source testing, monitoring, and AI SRE — as code.**

Supercheck brings Playwright test automation, k6 performance testing, uptime and synthetic monitoring, on-call, incident investigation, and public status communication into one platform. Use the web application, manage resources from the CLI, record browser tests with the Supercheck Recorder, and connect AI tools such as Claude, Cursor and VS Code over MCP.

[![Website](https://img.shields.io/badge/Website-supercheck.io-orange?logo=firefox)](https://supercheck.io)
[![Documentation](https://img.shields.io/badge/Docs-supercheck.io-blue)](https://supercheck.io/docs/app/welcome)
[![npm](https://img.shields.io/npm/v/@supercheck/cli?logo=npm&label=CLI)](https://www.npmjs.com/package/@supercheck/cli)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/supercheck-io/supercheck/badge)](https://scorecard.dev/viewer/?uri=github.com/supercheck-io/supercheck)

<a href="https://www.youtube.com/watch?v=2fIy3NTY9Ks"><img src="docs/public/supercheck-screenshot.webp" alt="Supercheck monitor details with uptime, response time and recent checks. Select to watch the overview video on YouTube." width="100%"></a>

<p align="center"><a href="https://www.youtube.com/watch?v=2fIy3NTY9Ks">▶ Watch the overview · 2 min</a></p>

## What Supercheck includes

- **Test automation:** browser, API, database, custom, agent (test your own AI agent), and k6 performance tests, with AI-assisted creation and failure analysis.
- **Monitoring:** HTTP, website and SSL, ping, port, MCP and heartbeat monitors, AI endpoint checks, scheduled synthetic browser checks, and maintenance windows.
- **On-call** (self-hosted: Supercheck 1.9.0 or later): rotating schedules shared by every project, cover for time off, and escalation policies that page the next person when nobody acknowledges an incident. Pages arrive by email and in your chat channels. Works from the web app, the CLI and MCP.
- **Investigation:** run logs, screenshots, traces, linked artifacts, and a read-only AI SRE Copilot and investigations over Supercheck evidence and the integrations you connect.
- **Command Center:** one page that shows whether something needs you now, who has it, and how your services are doing.
- **Communication:** alerts through email, Slack, Discord, Telegram, Microsoft Teams, webhooks and paging service presets, plus public status pages at an address you choose and subscriber notifications.
- **Mobile app (coming soon):** an iPhone and Android app for alerts, incidents and on-call.
- **AI tools (MCP):** a remote MCP server with OAuth that lets Claude, Cursor, VS Code and other clients read a project, work incidents and maintenance windows, and start AI SRE analysis, with permissions you grant per project.
- **Governance:** organizations, projects, six RBAC roles, API keys, audit trails, requirements traceability, and coverage snapshots.
- **Secure execution:** isolated execution environments, network restrictions, and resource limits for Playwright and k6 workloads.

<table>
<tr>
<td width="50%" valign="top">

### [Automate](https://supercheck.io/docs/app/automate)

Write, record and run end-to-end and load tests.

<img src="docs/public/screenshots/site/playground-editor.webp" alt="Playground editor with a Playwright checkout test" width="100%">

</td>
<td width="50%" valign="top">

### [Monitor](https://supercheck.io/docs/app/monitor)

Know when something breaks before your users tell you.

<img src="docs/public/screenshots/site/monitors-list.webp" alt="Monitors list with HTTP, website, port, heartbeat, MCP, AI endpoint and synthetic monitors" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### [Respond](https://supercheck.io/docs/app/investigate)

Failing monitors and jobs open an incident you can work from (on by default, per check), with AI SRE investigations that cite their evidence.

<img src="docs/public/screenshots/incident-evidence-brief.webp" alt="AI SRE investigation of a resolved incident with a conclusion, suggested checks and hypotheses" width="100%">

</td>
<td width="50%" valign="top">

### [On-call](https://supercheck.io/docs/app/investigate/on-call)

Page the person on call, and the next one when nobody answers.

<img src="docs/public/screenshots/site/on-call-schedule.webp" alt="On-call schedule with who is on call now, the calendar and upcoming shifts" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### [Communicate](https://supercheck.io/docs/app/communicate)

Tell your team first, then tell your users.

<img src="docs/public/screenshots/site/status-page-public.webp" alt="Public status page with a degraded performance banner, an active incident and 90 days of uptime per component" width="100%">

</td>
<td width="50%" valign="top">

### [Load testing](https://supercheck.io/docs/app/automate/performance-test)

Run k6 load tests and compare two runs side by side.

<img src="docs/public/screenshots/site/dashboard-k6-report-comparison.webp" alt="Run comparison dialog showing two k6 reports side by side" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### [AI test creation](https://supercheck.io/docs/app/automate/playground)

Describe what to test and get a Playwright or k6 script to review.

<img src="docs/public/screenshots/ai-create-prompt.webp" alt="Supercheck AI create-test dialog with a plain-language test description" width="100%">

</td>
<td width="50%" valign="top">

### [Requirements traceability](https://supercheck.io/docs/app/automate/requirements)

Link requirements to tests and track which ones are covered.

<img src="docs/public/screenshots/site/requirements-list.webp" alt="Requirements list with coverage status, priority, tags and Export button" width="100%">

</td>
</tr>
<tr>
<td colspan="2" valign="top">

### [Command Center](https://supercheck.io/docs/app/communicate/dashboard)

See whether something needs you, who has it, and what to do next.

<img src="docs/public/screenshots/site/dashboard.webp" alt="Command Center with the state of the project, open incidents, services and who is on call" width="100%">

</td>
</tr>
</table>

## Competitive landscape

Supercheck combines capabilities that are commonly split across test automation, synthetic monitoring, load testing, status communication, and incident-investigation products. The comparison below describes each product's primary, natively documented scope; integrations or adjacent products may extend it.

| Platform | Primary focus | Test automation | Synthetic / uptime | Load testing | Status pages | AI SRE |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| **Supercheck** | Unified reliability | ✅ | ✅ | ✅ | ✅ | ✅ |
| Checkly | Synthetic monitoring & testing | ✅ | ✅ | — | ✅ | Partial |
| Datadog | Observability & synthetics | Partial | ✅ | — | Partial | Partial |
| Better Stack | Observability & incident management | Partial | ✅ | — | ✅ | Partial |
| UptimeRobot | Uptime monitoring | — | ✅ | — | ✅ | — |
| BrowserStack | Browser & device cloud | ✅ | — | ✅ | — | Partial |
| Sauce Labs | Browser & device cloud | ✅ | Partial | — | — | Partial |
| Cypress Cloud | Cypress orchestration | ✅ | — | — | — | Partial |
| Grafana k6 | Performance & load testing | — | Partial | ✅ | — | Partial |
| Azure | Cloud test execution | ✅ | — | ✅ | — | — |
| Statuspage | Status communication | — | — | — | ✅ | — |
| Instatus | Status pages & uptime | — | ✅ | — | ✅ | Partial |
| HolmesGPT | AI SRE investigation | — | Partial | — | — | ✅ |
| PagerDuty | Event intelligence & response | — | — | — | — | ✅ |
| Resolve AI | AI production ops | — | — | — | — | ✅ |

\* Comparison snapshot: October 2026. Product capabilities may change. "Partial" means available through a separate product or plan, or with limited scope. The [pricing page](https://supercheck.io/pricing) compares costs for Checkly, Datadog, Better Stack and BrowserStack. Side-by-side pages: [Supercheck vs Checkly](https://supercheck.io/compare/checkly), [vs Datadog](https://supercheck.io/compare/datadog), [vs Better Stack](https://supercheck.io/compare/better-stack), and [all comparisons](https://supercheck.io/compare). Looking for an alternative to a specific tool? See [alternatives](https://supercheck.io/alternatives) to Checkly, Uptime Kuma, Better Stack, Datadog Synthetics and UptimeRobot.

## Get started

### Self-host Supercheck

Follow the [self-hosting guide](https://supercheck.io/docs/app/deployment/self-hosted) to install Supercheck on a Linux server and configure HTTPS, optional integrations, backups, and worker scaling.

### Install the CLI

The CLI requires Node.js 20 or later.

```bash
npm install -g @supercheck/cli
supercheck init
```

Create a token under **Settings → Organization → CLI Tokens**, then authenticate:

```bash
supercheck login --token sck_live_...
supercheck pull
supercheck diff
supercheck deploy
```

Manual AI SRE triage and investigations are enabled by default with a configured AI provider. Automatic AI work and live access to integrations remain opt-in. On-call engineers can use the incident number shown by `incident list` or its UUID:

```bash
supercheck incident list
supercheck sre triage <incident-number-or-uuid>
supercheck sre investigate <incident-number-or-uuid> --live-connectors
supercheck sre ask "Summarize the strongest evidence" --incident <incident-number-or-uuid>
supercheck on-call now    # needs CLI 0.10.0 or later
```

See the [CLI guide](cli/) and [command reference](https://supercheck.io/docs/cli/commands) for resource management, local execution, and CI/CD usage.

### Connect an AI tool (MCP)

On Supercheck Cloud, add [Supercheck from the Claude connectors directory](https://claude.ai/directory/connectors/supercheck). In Claude Code, Cursor, VS Code and other MCP clients, add the server URL `https://<your-supercheck-host>/api/mcp`. Each connection signs in with OAuth and is tied to one project. See [Connect an AI tool](https://supercheck.io/docs/mcp/connect) and the [tool reference](https://supercheck.io/docs/mcp/tools).

### Install the recorder

Record browser interactions as Playwright code and send them to the Supercheck Playground:

- [Chrome Web Store](https://chromewebstore.google.com/detail/supercheck-recorder/gfmbcelfhhfmifdkccnbgdadibdfhioe)
- [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/supercheck-recorder/ngmlkgfgmdnfpddohcbfdgihennolnem)
- [Source and build instructions](recorder/)
- [Recorder documentation](https://supercheck.io/docs/recorder)

## Architecture

```mermaid
flowchart TB
    Users[Users / CI/CD] --> T[Traefik Proxy<br/>SSL / Load Balancer]
    T --> App[Next.js App<br/>UI + API]
    App --> DB[(PostgreSQL<br/>Primary DB)] & Redis[(Redis + BullMQ<br/>Queue + Cache)] & S3[(RustFS<br/>Artifacts)]
    App --> SRE[AI SRE Engine<br/>Read-only investigations]
    SRE -.-> Private[Private Agents<br/>Outbound-only queries]

    Redis --> Workers[Workers<br/>NestJS + BullMQ]
    Workers --> Sandbox[Isolated Test<br/>Execution Sandboxes]

    style Users fill:#6366f1,stroke:#4338ca,color:#fff
    style T fill:#0ea5e9,stroke:#0369a1,color:#fff
    style App fill:#3b82f6,stroke:#1e40af,color:#fff
    style DB fill:#f59e0b,stroke:#b45309,color:#fff
    style Redis fill:#ef4444,stroke:#b91c1c,color:#fff
    style S3 fill:#8b5cf6,stroke:#6d28d9,color:#fff
    style SRE fill:#0ea5e9,stroke:#0369a1,color:#fff
    style Private fill:#8b5cf6,stroke:#6d28d9,color:#fff
    style Workers fill:#10b981,stroke:#047857,color:#fff
    style Sandbox fill:#059669,stroke:#047857,color:#fff
```

The application stores platform data in PostgreSQL, schedules work through Redis and BullMQ, and keeps execution artifacts in S3-compatible storage (RustFS in the bundled stack). Workers consume execution queues and run Playwright or k6 workloads in isolated execution environments. Increase `WORKER_REPLICAS` and set `RUNNING_CAPACITY` to the same value to increase execution capacity.

## Repository layout

| Path | Purpose | License |
| --- | --- | --- |
| [`app/`](app/) | Next.js web application and API | AGPL-3.0-only |
| [`worker/`](worker/) | NestJS orchestration and execution worker | AGPL-3.0-only |
| [`cli/`](cli/) | `@supercheck/cli` source and documentation | Apache-2.0 |
| [`recorder/`](recorder/) | Browser recorder based on Playwright CRX | Apache-2.0 |
| [`mobile/`](mobile/) | iPhone and Android app (coming soon) | AGPL-3.0-only |
| [`docs/`](docs/) | Product and deployment documentation | AGPL-3.0-only |
| [`deploy/`](deploy/) | Docker Compose deployment assets | AGPL-3.0-only |

## Documentation

- [Welcome](https://supercheck.io/docs/app/welcome)
- [Deployment](https://supercheck.io/docs/app/deployment)
- [Automate: tests, jobs, and runs](https://supercheck.io/docs/app/automate)
- [Monitor](https://supercheck.io/docs/app/monitor)
- [Investigate with AI SRE](https://supercheck.io/docs/app/investigate)
- [On-call](https://supercheck.io/docs/app/investigate/on-call)
- [Communicate: alerts and status pages](https://supercheck.io/docs/app/communicate)
- [Administration](https://supercheck.io/docs/app/admin/organization)
- [CLI](https://supercheck.io/docs/cli/commands)
- [MCP server for AI tools](https://supercheck.io/docs/mcp)
- [REST API](https://supercheck.io/docs/api)
- [Recorder](https://supercheck.io/docs/recorder)
- Guides: [Playwright synthetic monitoring](https://supercheck.io/blog/playwright-synthetic-monitoring) and [migrating from Checkly](https://supercheck.io/blog/migrate-from-checkly)
- [Changelog](https://supercheck.io/changelog) and [blog](https://supercheck.io/blog)

## Contributing and security

Contributions are welcome. Before opening a pull request, read [CONTRIBUTING.md](CONTRIBUTING.md) and follow the [Code of Conduct](CODE_OF_CONDUCT.md). Governance and release expectations are described in [GOVERNANCE.md](GOVERNANCE.md), help is listed in [SUPPORT.md](SUPPORT.md), and release history is in [CHANGELOG.md](CHANGELOG.md).

Use the [issue chooser](https://github.com/supercheck-io/supercheck/issues/new/choose) for reproducible bugs, documentation fixes, and feature requests, and [GitHub Discussions](https://github.com/supercheck-io/supercheck/discussions) for proposals and questions.

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Community integrations

| Integration | Description |
| --- | --- |
| [Azure DevOps](https://marketplace.visualstudio.com/items?itemName=ClinicalSupportSystems.supercheck-integration) | Community-maintained pipeline tasks and dashboard widget |

Community integrations are maintained outside the core Supercheck repository. If you have built one, open a [Discussion](https://github.com/supercheck-io/supercheck/discussions) to share it.

## License

The Supercheck app, worker (including Private Agent mode), mobile app, documentation, and deployment assets are licensed under [AGPL-3.0-only](LICENSE). The [CLI](cli/LICENSE), from version 0.3.1, and [recorder](recorder/LICENSE) are Apache-2.0. Third-party licenses and notices remain in effect; earlier releases retain their original terms.

The Supercheck name and logo are covered by the [trademark policy](TRADEMARKS.md).

## Community

[![GitHub Issues](https://img.shields.io/badge/GitHub-Issues-181717?logo=github&logoColor=white)](https://github.com/supercheck-io/supercheck/issues)
[![GitHub Discussions](https://img.shields.io/badge/GitHub-Discussions-181717?logo=github&logoColor=white)](https://github.com/supercheck-io/supercheck/discussions)
