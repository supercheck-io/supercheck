# Changelog

Notable changes to the Supercheck app and worker, including upgrade requirements for self-hosted installations. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The CLI is versioned separately; see [cli/CHANGELOG.md](cli/CHANGELOG.md). Prerelease builds (`-canary.N`) are not listed.

## [Unreleased]

## [1.7.0] - 2026-12-05

This release adds heartbeat and MCP monitors, the AI endpoint preset, agent tests, maintenance windows, declared incidents with reminders and escalation, a post-mortem timeline and post-mortem API access, a service map, guided project setup and paging-service channels. Read the upgrade notes first: several migrations must be applied before you update the app.

### Upgrade notes
- **Encryption key rotation.** Secrets saved from this version on record which `SECRET_ENCRYPTION_KEY` encrypted them. To rotate, set the variable to `NEW_KEY,OLD_KEY` on the app and every worker; new writes use the new key and existing secrets stay readable through the old one. Upgrade the app and every worker first, because earlier versions read the whole value as one key. Existing secrets need no migration and keep working with the same key. Items move to the new key only when re-saved, so keep the old key listed until every connector, channel, webhook and variable secret has been re-entered. A single key behaves as before, including a key that contains a comma unless it is two or more comma-separated parts of 32 characters or more. No new environment variable.
- **Migration `0091`.** Adds `monitors.raw_purged_before` (nullable, no table rewrite), the time before which retention cleanup has deleted a monitor's raw results; the daily and hourly rollups never rewrite an existing aggregate of a period before it. It waits at most 5 seconds for the `monitors` lock and otherwise fails, so run it again. It also tunes autovacuum on `monitor_results`, `monitor_aggregates` and `monitor_cycles` (vacuum at 2% dead rows, analyze at 1%) so space freed by retention cleanup is reused steadily. Changing these settings needs table ownership: when the migrating role does not own a table, the migration prints a WARNING and leaves it unchanged, and the table owner can run `ALTER TABLE <table> SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.01)` later. A table locked for more than 5 seconds is skipped the same way. No new environment variable.
- **Monitor result cleanup now runs hourly.** The schedule is `10 * * * *` (was `0 2 * * *`), the batch size is 5000, and the cap of 500000 rows now applies per organization per run instead of per run (aggregates cleanup too). The cleanup schedules and limits are no longer settings; see Removed. No new environment variable.
- **Retention catches up after upgrading.** An organization without a plan now keeps raw monitor results for the shortest raw window (7 days) instead of 30, so the first cleanup runs after the upgrade delete a backlog. Each run stops after 40 minutes and the next hourly run continues, and the app logs a `retention_lag` error until cleanup has caught up.
- **New queue `data-lifecycle-urgent`.** Trial lifecycle, the deletion sweep and the credential revocation retry move off `data-lifecycle-cleanup` to their own queue, so a long retention run no longer delays them. Update the app and the worker together; an app replica of the previous release still schedules them on the old queue, which keeps working until every replica runs this version.
- **Migration `0089`.** Updates the stock `pro` `plan_limits` row from 7 to 30 days of raw monitor-result retention. `plus`, `unlimited` and edited values are unchanged. No new environment variable.
- **Migration `0088`, then the app.** Adds the columns that record which trial usage emails were sent and raises active trials still on the old 150-minute browser budget to 1,000 minutes. Apply it before you update the app. No new environment variable.

- **Default email sender name.** With `SMTP_FROM_NAME` unset, the app and the worker now send as `Supercheck <SMTP_FROM_EMAIL>` instead of the bare address, so every email shows the same sender. Set `SMTP_FROM_NAME` to use another name; a name already in `SMTP_FROM_EMAIL` still wins.
- **Email subjects changed (mail filters).** Sign-up, password reset, invitation and test emails now share the `[Supercheck]` prefix with alerts (alerts and invitations read `<Event>: <Name>`): `[Supercheck] Verify your email address`, `[Supercheck] Reset your password`, `[Supercheck] You're invited: <organization>`, `[Supercheck] Test email`. Update any mail rule that matched the old subjects. No new environment variable.

- **Migration `0086`.** Adds the `project_setup_state` and `user_preferences` tables for project setup. Apply it before you update the app. No new environment variable.
- **Migration `0084`, then the app, then the worker.** `0084` adds `maintenance_windows` and `maintenance_window_targets`, `monitor_results.in_maintenance` (default false, no table rewrite) and `incidents.maintenance_window_id`. It sets a 5-second lock timeout because `monitor_results` takes constant inserts; if it times out, run it again. An older worker keeps working and simply does not mute for maintenance windows. No new environment variable.
- **Migration `0083`.** Adds the `sre_incident_resources` table. Apply it before you update the app. No new environment variable.
- **Order for this release: migration `0080`, then the worker, then the app.** Adds the incident reminder and escalation columns. Existing policies keep reminding once until you set a repeat. No new environment variable.
- **Custom webhooks are retried.** Every webhook channel, not only paging presets, is now retried up to 3 times on HTTP 429, 5xx and network errors. A receiver that processed a request but answered late or with a 5xx may get it twice; make custom receivers idempotent (use `dedupKey`).
- **Worker before the app (AI endpoint preset and monitor credentials).** No new settings. The new worker is inert until a monitor uses the AI endpoint preset or a credential from a project secret, which only the new app can save. An older worker would run those monitors without their key and report them down.
- **Database migrations.** Apply migrations `0077` to `0079` before you update the app and the worker, after `0075` and `0076` from the job and monitor deletion change. `0078` and `0079` build indexes concurrently and run outside a transaction.
- **Organization deletion changed.** Deleting an organization no longer removes it immediately. The owner requests it (typing the organization name, after a recent sign-in), the organization is read-only for 14 days, and only then is it purged. `ORG_DELETION_GRACE_DAYS` changes the window (`0` purges at once and is honored on self-hosted installations only). Without SMTP no email is sent and the app confirms the date instead.
- **New optional settings.** `ORG_DELETION_GRACE_DAYS`, `ORG_DELETION_REAUTH_MINUTES` (default 10), `AUDIT_EMAIL_SCRUB_DAYS` (default 30), and `DELETION_PURGE_CONCURRENCY`, `DELETION_BATCH_SIZE`, `DELETION_BATCH_PAUSE_MS` and `DELETION_MAX_ATTEMPTS` for the background purge are documented in `app/.env.example`.
- **Database migrations (earlier).** Apply migrations `0059` to `0063` before you update the app and the worker. They add an index and a waiter count on private agent jobs, an origin on investigation runs, an index for trial key lookups and incident alert counts.
- **New optional settings.** `PRIVATE_AGENT_JOB_RETENTION_DAYS` (default 30) sets how long finished private agent jobs are kept; each connector's newest job always stays. `SMTP_FROM_NAME` and `SMTP_REPLY_TO` set a display name and a Reply-To address on every email.
- **Rate limiters fail closed.** Invitations and API key verification now return `503` with a `Retry-After` header when Redis is unavailable, instead of letting requests through unthrottled.
- **Re-run `setup-k3s.sh` (required for self-hosted).** Every test run now first checks that the sandbox network policy blocks the Kubernetes API, and refuses to run user code if it does not. Installs whose execution policy predates 1.5.0 (for example, upgraded by pulling new images without re-running `setup-k3s.sh`) fail every run with *Infrastructure error: execution network isolation not enforced*. `install.sh --upgrade` and the documented manual upgrade already re-run it; otherwise run `sudo bash setup-k3s.sh --execution-plane-only` on the main server and on every worker server. Clusters that do not enforce Kubernetes NetworkPolicy cannot run tests.
- **MCP clients.** A new connection gets `mcp:read` only unless you tick **Manage incidents** (`mcp:incidents:write`) or **AI SRE** (`mcp:sre`) on the approval screen, whatever scopes the client asked for.
- **Monitor check groups: migration `0074` and rollback.** Migration `0074` adds `monitor_group_evaluations`, which now holds the alert receipt of each worker-aggregated check group instead of `monitor_results.details`. Apply it before you update the worker. `MONITOR_GROUP_EVALUATION_RETENTION_DAYS` (default 14, minimum 2) sets how long receipts are kept. For this release the worker also writes the old receipt into one `monitor_results` row when it sends a group's alerts, so rolling back to an earlier worker neither re-counts nor re-alerts a group. A group's alerts are sent under a 2-minute lease: a retry never double-sends (one that meets a live lease fails as busy and retries after it), and if a worker dies between claiming and sending, the next retry after the lease delivers the alert, which can duplicate it in that rare window (logged as `monitor_group_notification_lease_expired`). That second write is temporary and is removed in the next release; after that, rolling back below this version is not safe.

### Added
- **Copilot history loads faster.** The history list sends each chat's newest 20 messages; **Load earlier messages** pages in older ones, and searching history looks through every message on the server.
- **Incident notes, status changes and post-mortem saves over the API, CLI and MCP.** `POST /api/sre/incidents/{id}/notes`, `PATCH /api/sre/incidents/{id}` and `PUT /api/sre/incidents/{id}/postmortem` run the same code as the incident page, with the same permission, validation and audit entries. MCP adds `add_incident_note`, `update_incident` and `save_incident_postmortem` (scope `mcp:incidents:write`).
- **Job page.** Each job has its own page at `/jobs/<job id>`: schedule and next run, **Run** and **Edit**, pass rate, average duration, last result and runs in the last 30 days, a pass/fail bar per run, its tests, and its run history (20 per page, with **Status** and **Trigger** filters). Open it with **Open job** in the job's side panel or from a run report's breadcrumb. A job in another project shows **Page Not Found**.
- **Service map.** The Services page has a **List | Map** toggle (`?view=map`). The map draws active services and their approved dependencies, highlights services with an open incident with its severity and number, in the same colours as incident badges, and opens a service on click or Enter. It has zoom, pan and fit controls and works on phones, where it opens on the service with the worst open incident. No migration and no new environment variable.
- **SSL check when creating a website monitor.** The SSL certificate check is offered while creating a website monitor, not only when editing it. It can be turned on for an `https://` target only.
- **Cancel a run from the run page and the runs list.** Running runs show **Cancel run** to roles that can cancel runs. A cancelled run reads **Cancelled** on the run page, as in the list; while the worker is still stopping you see **Cancellation requested**.
- **Check results filters.** The **Recent Check Results** table on a monitor has a **Failures only** switch, and its date filter offers only the days whose check details are still kept (the calendar says how many). The API takes `status=failed` on `GET /api/monitors/{id}/results`; the pagination total counts the same filter.
- **Trial: 1,000 browser minutes and usage emails (Cloud).** The free trial now includes 1,000 browser minutes for Playwright tests and synthetic monitors (was 150). Trial owners get an email when 50% and again when 100% of them are used, each with a link to choose a plan, once per threshold. k6 and AI limits are unchanged.
- **Simpler pricing page.** One plan grid, shared by the public pricing page and the in-app plan picker, with the same allowances, overage rates and wording.

- **MCP: more maintenance and incident tools.** `get_maintenance_window` (read), and with `mcp:incidents:write`: `update_maintenance_window`, `delete_maintenance_window` (needs monitor delete permission; refused while the window is on a status page) and `update_incident_resources`. `get_context` reports whether the organization is scheduled for deletion.
- **API reference.** Projects and project members (`/api/projects`, `/api/projects/{id}`, `/api/projects/{id}/members`) are now in the OpenAPI document, and the `ORG_PENDING_DELETION` error is documented.
- **Project setup.** A guided first run for every project: pick what you use Supercheck for (this orders the steps and the sidebar), then add your app, alert channels, uptime and SSL monitors (plus a heartbeat, AI endpoint or MCP monitor) and a status page, and create them in one step with a per-item retry. Until it is finished or dismissed, the dashboard shows a **Getting started** checklist whose ticks come from what exists in the project. New sign-ups land on setup; **Create and set up** starts it for a new project. Invited members only answer the focus question. It can scan your app to suggest monitors, suggest requirements with AI (Beta), connect AI SRE tools and copy alert channels or connectors from another project. See [Project Setup](https://supercheck.io/docs/app/project-setup).
- **Agent test.** A new test type for your own AI agent: connect to a chat model, an HTTP agent, an A2A agent or an MCP tool with `@supercheck/agent-test`, send a prompt several times with `agent.repeat`, and assert on the pass rate, tools called, latency and tokens. The run page shows an **Agent results** card. A synthetic monitor on an agent test defaults to a failure threshold of 3 and a `sev3` incident, and a single failed run sends a **Single failed agent run** warning (on by default). Agent tests run only in the cloud, and in the CLI they are a `*.pw.ts` file with `// @type agent`. Upgrade: the app rolls before the worker, so agent tests are refused while any worker still runs the old version, and wait for a worker when none is running. See [Agent Test](https://supercheck.io/docs/app/automate/agent-test).
- **CLI keeps the test type.** `supercheck pull` writes a `// @type` line for agent, API, database and custom tests, and `deploy` and `diff` read it. Before, a pulled API, database or custom test came back as a browser test on the next deploy.
- **MCP monitor.** Check a remote MCP server (Streamable HTTP) with one monitor: the login, tools that must exist, and an optional read-only tool call. **Auto** protocol tries the stateless `server/discover` handshake and falls back to the 2025 `initialize` handshake. The login is a bearer token or custom header from a project secret. A changed tool list, description or schema sends a **Tools changed** warning, because tool descriptions are instructions to the calling model; a slow stretch sends an optional **MCP slow** warning. A down check opens a `sev2` incident by default. CLI: `monitor create --type mcp_server` with `--secret`, `--header`, `--protocol`, `--require-tool`, `--call-tool`, `--call-args`, `--expect` and `--slow-ms`.
- **AI endpoint preset warnings.** Optional warnings for slow first token (`--warn-first-token-ms`), a changed serving model (on by default) and high token use (`--warn-tokens`). They notify but never open an incident.
- **Heartbeat monitors and warnings.** A new monitor type for cron jobs, backups and scheduled agents: the job calls a secret ping URL (`/start` and `/fail` optional), and the monitor goes down with a failure alert and a sev2 incident when no ping arrives within the interval (1 minute to 31 days) plus a grace period. The ping URL can be revealed and rotated by editors and above (`GET /api/monitors/{id}/heartbeat-url`, `POST .../rotate`). **Warnings** are a new kind of alert that notifies your channels without opening an incident and never goes to paging services; the first one, **Ping is late**, is off by default. Also in the CLI (`monitor create --type heartbeat --every 1h --grace 10m`, `monitor heartbeat-url`, `heartbeat ping`), monitors-as-code (`alertConfig.warnings`), the MCP `list_monitors` and `get_monitor` tools and status pages. See [Heartbeat Monitors](https://supercheck.io/docs/app/heartbeat).
- **Maintenance windows.** Schedule one-off or recurring maintenance (daily, weekly on chosen days, monthly including the last day) for the whole project, services or monitors, in any time zone. Monitors keep running, but alerts, new incidents and reminders for alert-opened incidents are muted, failures do not count toward the alert threshold, and uptime leaves the window out. A monitor still down after the window alerts on its usual threshold. One-off windows can be shown on status pages. End, extend and cancel take effect at once. In the Monitors **Maintenance** tab, on monitor and service pages, Quick Create, Cmd+K, `/api/maintenance-windows`, `supercheck maintenance` and MCP tools.
- **Declare an incident from anywhere.** Declare an incident by hand from the incidents page, Quick Create, the command menu (Cmd+K) or a service or monitor page, with an optional service (its owner is assigned), affected monitors, a commander and a public status page post. Alerts from an affected monitor join the declared incident instead of opening a duplicate. Also `POST /api/sre/incidents`, `PATCH /api/sre/incidents/{id}/resources`, `supercheck incident create` and the MCP tool `create_incident`. Declaring is rate limited (10 per minute per user, 60 per hour per organization).
- **Post-mortem timeline.** Drafts name linked alerts that had no stored title, mark where a long incident's middle events were left out, keep the investigation run that identified the cause over a later inconclusive re-run, and say who declared a manual incident.
- **Repeat until acknowledged and one escalation step.** The project's Default incident policy now reminds about an unacknowledged incident on a schedule (first after N minutes, then every M minutes, at most K reminders) and can escalate once, after E minutes, to a channel or a project member. Reminders stop on acknowledge, resolve or a lowered severity, wait during scheduled maintenance, and are capped at 30 sends per organization per hour. Each reminder, escalation and failed page is recorded on the incident timeline. The policy is readable and settable through `GET`/`PUT /api/notification-policy`, `supercheck incident policy get|set` and the MCP tool `get_incident_policy`.
- **Paging services as channels.** PagerDuty, Jira Service Management (new preset), Splunk On-Call, Better Stack and incident.io are listed as paging channels. **Send test page** (and `POST /api/notification-providers/{id}/test`, `supercheck notification test <id> [--resolve]`) sends a test page through a saved channel and shows the receiver's HTTP status. The channel list shows each channel's health from its latest delivery (`health` in `GET /api/notification-providers`).
- **AI endpoint preset for HTTP monitors.** Check an OpenAI-compatible chat-completions API with one short streamed call: catches a rejected key, out-of-credit and rate-limit replies, errors inside a 200 reply, a cut-off or empty stream and a slow first token, and records first-token time, served model and token counts. The API key is a reference to a project secret, never stored on the monitor. Also in the CLI (`monitor create --preset ai-endpoint`), monitors-as-code and the MCP `get_monitor` tool.
- HTTP monitor Bearer tokens and Basic-auth passwords can come from a project secret (`config.auth.secretKey`) instead of being stored on the monitor. Existing inline credentials keep working; the form suggests moving them to a secret.
- **Check after every ship.** `supercheck job run --wait` waits for the cloud run and exits 1 if it fails and 5 on timeout. A new agent guide (`supercheck skills ship`) and docs page tell Claude Code, Codex, Cursor and GitHub Copilot to run your job after each deploy and stop on failure.
- **Free tools on supercheck.io.** Eight no-signup checks at `/tools`: website uptime, API endpoint, HTTPS, security headers (A+ to F), agent readiness, DNS lookup, social preview and domain expiry, plus a `/tools/bot` page for SupercheckBot and its opt-out. Each check runs once per request and needs a Turnstile token. Self-hosted docs builds without `NEXT_PUBLIC_CHECKS_API_URL` show the method only.
- **Monitor this.** A tool result opens the monitor create form with the target, title and (for HTTP monitors) GET or HEAD filled in, and the SSL check on for https sites. Signed-out visitors go through sign-in, plan selection and checkout and still land on the filled-in form.
- **Safer job and monitor deletion.** Deleting a job or monitor now hides it at once and removes its runs, results and files in the background in bounded batches. Migrations `0075` and `0076` add the deletion queue, the `deleting_at` flags and their indexes; apply them before you update the app and the worker. A target being deleted reads as not found everywhere (lists, counts, dashboards, MCP, status pages, run views and notifications).
- Organization deletion has a pending window: a banner with a countdown for every member, **Cancel deletion** for the owner, read-only access meanwhile, and emails to the owners on request, 7 days and 1 day before, and on completion. Super admins can **Purge now** with a recorded reason from the **Deletions** tab. New endpoint `POST /api/organizations/{id}/cancel-deletion`.
- Projects are soft-deleted and can be restored by owners and admins for 7 days (**Recently deleted projects**), then purged in the background. New endpoints `POST /api/projects/{id}/restore` and `GET /api/projects/deleted`.
- `GET /api/audit` accepts a `cursor` for stable paging, and the audit log table loads the newest 100 events with **Load older events**.
- Monitors can open incidents without any notification channel, so incident-only monitoring works.
- Incidents report `alertCount` (the opening alert plus repeats while the incident stayed open) and `lastAlertAt` in the API and in the MCP `get_incident` tool.
- Read a post-mortem from the API (`GET /api/sre/incidents/{id}/postmortem`) and the CLI (`incident postmortem`).
- MCP: `get_incident_timeline`, `list_notification_channels`, and `get_incident` returns the post-mortem.
- Single-test runs (CLI `test execute`, playground) report their `testId` and test count, and their report is found by `GET /api/runs/{runId}`.
- **Delete connectors and Private Agents.** **Delete connector** in a connector's row menu and **Delete agent** in a Private Agent's row menu remove it with its credentials and history, after a confirmation. Deleting a connector also fails its queued and running agent jobs, and a Private Agent that connectors still use is refused until they are deleted or moved to another agent. Evidence already collected in investigations is kept.

### Changed
- **Simpler sidebar.** The sidebar now has three groups: **Check** (Monitors, Tests, Jobs, Runs), **Respond** (Incidents, Copilot) and **Communicate** (Status Pages, Notifications). Services, Requirements and Variables moved to a folded **More** group that opens by itself on those pages. Check, Respond and Communicate are always open. **Quick Create** is now one **Create** menu at the top, grouped the same way, with **All options** for the full Create page; the separate Create entries under Automate and Monitor are gone. A **Search** entry opens the command menu (Cmd+K), which lists pages in the same order. Monitors and Incidents show a red count of monitors down and open incidents, and Runs a count of job runs running or waiting. The sidebar is the same for everyone: the focus chosen in project setup now only orders the setup steps. The Services table no longer starts with an ID column; use **Copy ID** in the row menu. No migration and no new environment variable.
- **MCP: choose each permission when you connect.** The approval screen always shows **Read** (always on), **Manage incidents** and **AI SRE**, each with the tools it unlocks, even when the client asked only to read. A new connection starts with Read only; the app gets only what you tick (plus refresh access if it asked for `offline_access`). Reconnecting starts from the earlier grant, and approving replaces it, so unticking removes a permission. Incident, maintenance and AI SRE tools are now listed on every connection: without the permission, a call your role allows returns `scope_required` (naming the scope and how to reconnect) before anything runs or any AI credit is used. `get_context` returns `missingScopes` and `howToEnable`, and **Connected apps** shows the permissions each connection holds. No migration and no new environment variable.
- **AI SRE staged log searches through Private Agents.** Investigations now run the staged log searches (statistics first, then samples) on Loki, Splunk and New Relic connectors reached through a Private Agent, as they already did on direct connectors. On Loki, a plain selector in the statistics stage runs as one count for the window. Update Private Agents to this release.
- **AI SRE log evidence groups repeated lines.** Log searches (Loki, Elasticsearch/OpenSearch, Splunk, Google Cloud Logging, Azure Log Analytics and New Relic `FROM Log`) fetch 5 times the row limit, at least 100 and at most 300 lines, and group lines that differ only in IDs, timestamps, addresses or durations. Each group is one evidence item, the newest line, or the oldest when JSON lines are grouped by their message field (their other fields may differ), whose summary starts with the count and first and last seen, such as `×90 · first 10:02:11 · last 10:14:55 UTC`. Errors come first, led by the most repeated line and then lines seen once, and **Max rows** applies after grouping, so an older error behind a burst of repeats reaches investigations, Copilot and the evidence brief. The tool trace reports raw rows and kept items. Private Agent searches are not grouped yet. No migration and no new environment variable. See [Connectors](https://supercheck.io/docs/app/investigate/connectors#log-grouping).
- **Long forms and detail views open in a side sheet.** Adding a connector, service, maintenance window, variable, notification channel, status page component or status update, declaring or editing an incident, and the audit log, Private Agent and evidence details now open in a panel on the right instead of a centred dialog; requirement details use the same panel. The header and the Cancel and save buttons stay in place while the form scrolls, and the panel fills the screen on a phone. Short forms and confirmations stay dialogs.
- **Status page posts notify subscribers only when you choose to.** **Notify subscribers** starts unticked in the post and update dialogs, and the API default is `false`, so a post emails no one unless it asks to. For scheduled maintenance the choice also covers the automatic start and end notices.
- **Monitor and run pages and APIs are scoped to the active project.** Opening a monitor or run of another project answers `404`, also for a CLI token of another project; a project you may not use answers `403` instead of `500`.
- **Status page uptime bars for components without monitors.** They are green unless a status update affected the component, timed by the status the update set (major outage counts fully, partial outage 30%, as on Atlassian Statuspage): yellow for any downtime, red from an hour in a day, blue for maintenance, grey only before the component was created. Components with linked monitors keep check-based bars.
- **Status page polish.** The status banner keeps white text by darkening the status colour just enough for 4.5:1 contrast. The subscribe dialog offers **Only specific components** (in two columns, only with more than one component) and full-width channel tabs; following a single incident moved to **Subscribe** on that incident's page. The in-app **Preview** opens full screen, like test reports.
- **Retention cleanup.** Raw monitor results are deleted per monitor in bounded batches every hour, organization by organization, with a per-organization cap so one large organization cannot hold up the others, and a run that runs out of time carries on in the next one. Status-change results are still kept. Daily uptime history is now kept at least 90 days on every plan, so a status page's 90-day uptime bar fills in over time (organizations that kept daily rows only 30 days see older days appear as new days are recorded); hourly metrics follow the plan's aggregated retention (they were kept 7 days). Raw results are deleted in whole UTC days, so a day's daily uptime is never recomputed from partly deleted results; this keeps up to one extra day. Aggregate cleanup is batched the same way and also carries on from where a stopped run ended. Job run cleanup no longer runs its fallback sweep when organizations exist but none has a usable retention setting. An organization with no plan keeps 7 days of raw results and the shortest plan's aggregated window (30 days hourly, daily uptime 90), and one whose new subscription has not set a plan yet is skipped until it does. Self-hosted fallbacks now match the seeded plan (7 days raw, 90 days aggregated and job data).
- **Pricing and trial copy.** A new FAQ explains how long check details and uptime history are kept, and the trial-end and cancellation answers say that check details older than 7 days are deleted once there is no plan.
- **Only the organization owner can change spending limits.** Admins see the cap read-only and still choose usage alert thresholds and billing contacts. The API answers `403` to an admin who sends cap fields.
- **AI details and Agent results are popovers.** On an AI endpoint monitor, first token, tokens per call, the prompt/completion split and the requested and served model are in an **AI details** button beside the availability chart; the header keeps the same three groups as HTTP monitors. On a run, **Agent results** is a button in the run header and turns red when an attempt failed.
- **Faster first load.** The dashboard streams with the page, the app shell reads admin, impersonation, preference and setup state once instead of through five requests, and the runs analytics charts load only when their tab opens. Critical JavaScript is about 27% to 33% smaller on the dashboard and the monitor list.
- **Public sign-in limits are shared across replicas.** Sign-in and other authentication rate limits count in Redis and key on the client IP resolved by `TRUSTED_PROXY_HOPS`. If Redis is down they allow requests. A draft status page answers like a missing one, and an anonymous status-page webhook subscriber only sees **Could not reach the endpoint** (owners resending verification see a coarse reason).
- **CLI configuration lookup order.** `link`, `discover` and the config loader now look for `supercheck.config.ts`, then `.js`, then `.mjs`. Before, `link` preferred `.mjs`, so a project with both files could be linked to a file the CLI then ignored.

- Page and section info icons now open the same click-to-open popover (icon and title, then short items) instead of a hover tooltip or a long paragraph.
- **The notification channel dialog is easier to scan.** Every channel type and paging preset (PagerDuty, Jira Service Management, Splunk On-Call, Better Stack, incident.io, custom webhook) now has a logo in the type picker, the preset picker and the Provider column. The picker has group headings and separators, labels use sentence case, fields show example placeholders and helper text, required fields are marked, Enter no longer submits by accident, and the Test connection result shows inline in the dialog.
- **Email templates.** One shared shell: Supercheck logo (served from your instance's own app URL; omitted when none is set, so self-hosted installs never contact supercheck.io), a "why you received this" line with a link to notification channel, usage or billing settings, one primary button style, row-header detail tables, a document title, and times shown as UTC with an explicit zone (monitor and job alerts and deletion dates included). Trial and usage emails say you receive them because you manage billing, true for owners and admins alike. Alert titles in the body match the subject (`Monitor Down: <name>`), and preheaders drop the `[Supercheck]` prefix.
- **Monitor detail layout.** Recent Check Results now fits beside the charts without a horizontal scrollbar on desktop: Location and Error share the remaining width, a long error ends in an ellipsis and shows in full on hover, and the table fills the height of the charts and shows as many rows as fit. MCP server monitors no longer have an "MCP server" stat card; the server, version and protocol sit in the Tools panel header. Heartbeat monitors show the ping URL beside an overview of schedule, last and next ping, run duration and uptime, with the ping history full width below.
- **Include live sources is on by default** for incident investigations when the project has a validated connector and you may use live connectors. You can still turn it off per run.
- **Connector preview is easier to use.** The Integrations tab names the project it shows and offers a project switch, and its list now reloads when the project changes. "Preview data" (was "Search connector evidence") opens with a query that already fits the selected service, shows results as a compact list that expands for details, explains empty results with a one-click wider window (up to 24 hours, when the connector limit allows it), and shows errors inside the dialog. A connector that is not valid shows its last validation error under the status.
- **Agent tests are harder to leak from.** Every project secret is now redacted from agent results and report transcripts, wherever the script used it (headers, URL, request body, prompt) and also when the agent echoes it URL- or base64-encoded. Agent requests no longer follow redirects: an endpoint that redirects (for example `http` to `https`, or `/mcp` to `/mcp/`) now fails with the redirect target, so point the test at the final URL. A reply over 5 MiB fails the request. `repeat()` stops in time for a short (trial) run to still save its Agent results.
- **Invalid test types are refused.** Creating, updating, validating, listing or running a test with an unknown type now returns `400` instead of saving a browser test. Case and surrounding spaces are ignored (`" Agent "` is `agent`), in the API, CLI and MCP.
- **Cancel works while Redis is down.** The run is marked cancelled, so no worker starts it, and the request answers `202` with `signalSent: false`; retry once Redis is back to stop a run that is already executing.
- **Lapsed organizations (Cloud).** An organization with no paid plan and no active trial can no longer declare incidents or create, change or extend maintenance windows, and an incident it opens does not start an automatic AI investigation. Over the API this answers `402` with `code: "subscription_required"`; the MCP tools `create_incident`, `create_maintenance_window` and `extend_maintenance_window` fail with `subscription_required`, and the CLI prints the server's message. Viewing, acknowledging and resolving incidents and ending or cancelling windows still work. Self-hosted installations are not affected.
- **Secrets are hidden while an organization is pending deletion.** The reveal action is refused with `ORG_PENDING_DELETION` for every role, super admins included; viewing and exporting still work.
- Status-page scheduled maintenance now also stops failure counting and is left out of uptime, the same as maintenance windows.
- `DELETE /api/organizations/{id}` schedules the deletion instead of deleting. The body is now `{ "confirmName": "<organization name>" }` (the old `confirmOrganizationId` is no longer accepted), and it answers `403` with code `REAUTH_REQUIRED` when the session is older than a few minutes. The synchronous teardown path is removed. `DELETE /api/projects/{id}` is a soft delete.
- Deleting a monitor or job resolves its open incidents (acknowledged ones too) with a system note on the timeline; no notification is sent. A k6 run of a job deleted while it ran reports that the job was deleted instead of a user cancellation.
- Audit log entries are kept for 12 months and then removed; email addresses in their details are replaced by a hash after 30 days.
- `PATCH /api/monitors/{id}` merges `config` and `alertConfig` as a JSON merge patch: objects merge, arrays replace and `null` deletes a key. `PUT` still replaces `config` as a whole. Invalid notification providers, a blank name or a non-object `alertConfig` return `400`.
- `PATCH /api/monitors/{id}/status` accepts only `up`, `down`, `paused` and `pending`, and pausing now also disables the monitor. Resuming a monitor re-checks the plan limit and, on Supercheck Cloud, the subscription, and can return `403` (`plan_limit`), `402` or `503` with `Retry-After`.
- AI analysis of jobs, k6 runs and monitors needs edit permission, as AI Fix does, because it spends AI credits.
- Notification providers need a name of 1 to 255 characters, and job alert messages are limited to 1,000 characters.
- Invitations stop working when the person who sent them is removed, demoted or leaves, and platform administrator accounts cannot accept an invitation.
- Revealing a secret value is refused (and audited) while a super admin impersonates a user.
- Status pages: re-subscribing the same unverified email or webhook within 5 minutes is refused, Slack subscriptions must use `https://hooks.slack.com`, a component ignores paused or never-checked monitors while others report, upcoming maintenance has its own section, and a draft page's **View** opens the signed-in preview.
- Emails share one template and palette, and the worker pools its SMTP connections.
- Reminders for unacknowledged incidents count from the latest reopening, and the three-attempt cap on automatic investigations counts only automatic runs.
- The incident page now uses **Overview**, **Investigation** and **Post-mortem** tabs instead of side sheets, with the open tab kept in the URL. Unsent notes, drafts and a brief that is still generating survive a tab switch. **Ask Copilot** opens the Copilot page scoped to the incident.
- The incident summary card shows a short AI summary and says when it comes from the evidence brief or triage. Only a completed investigation shows a confidence rating. Summaries end on a whole sentence, the Overview tab no longer repeats the resolution above the summary, and AI actions on the incident page use subtly coloured buttons.
- **Test and job names are unique in a project.** Creating or renaming a test or job to a name another one in the project already uses is refused, ignoring case and surrounding spaces. Existing duplicates stay editable. The API answers `409` with the reason.

### Removed
- The public demo server. The `DEMO_MODE` setting and demo badge, the demo origin in the recorder extension and the demo entry in the OpenAPI servers are gone; the recorder dialog now reads "Cloud connects automatically". Self-hosted installs lose nothing.

- Opsgenie alert channel and AI SRE connector (Atlassian has ended Opsgenie sign-ups)). Switch any existing Opsgenie channel to the Jira Service Management preset or a custom webhook, and delete any Opsgenie connector.
- The unused `type: "file"` attachment option on `POST /api/sre/chat` (it now returns `400`) and the `S3_SRE_ATTACHMENTS_BUCKET_NAME` setting. Nothing could upload to that bucket. You can delete an empty `sre-chat-attachments` bucket.
- Removed the legacy k6-job-scheduler queue; all scheduled jobs use job-scheduler. Upgrading from 1.6.0 with more than one app replica: stop every old app replica before starting the new version, so no old replica edits a k6 schedule in the removed queue. Leftover `bull:k6-job-scheduler:*` keys are never read and can be deleted.

- Cleanup tuning settings, now fixed at their previous defaults and ignored if set. `MONITOR_CLEANUP_*`, `MONITOR_AGGREGATES_CLEANUP_*`, `JOB_RUNS_CLEANUP_*`, `WEBHOOK_CLEANUP_*`, `ALERT_HISTORY_CLEANUP_*` and `AUDIT_LOGS_CLEANUP_*`, each with `_ENABLED` (always on), `_CRON`, `_BATCH_SIZE` and `_SAFETY_LIMIT`: schedules `10 * * * *`, `30 2 * * *`, `0 3 * * *`, `0 4 * * *`, `30 4 * * *`, `0 1 * * *`; batch sizes 5000, 5000, 100, 1000, 1000, 1000; caps 500000, 500000, 10000, 100000, 100000, 100000. A cleanup you had switched off now runs; retention windows still come from your plan settings. Also the unused type declaration `NEXT_PUBLIC_SELF_HOSTED`.

- More fixed settings, ignored if set: `MONITOR_AGGREGATION_HOURLY_*` and `MONITOR_AGGREGATION_DAILY_*` (`_ENABLED`, `_CRON`; always on, `5 * * * *` and `15 0 * * *`), `PLAYGROUND_CLEANUP_ENABLED`, `PLAYGROUND_CLEANUP_CRON` and `PLAYGROUND_CLEANUP_MAX_AGE_HOURS` (always on, `0 5 * * *`, 24 hours), `DELETION_SWEEP_ENABLED` and `DELETION_SWEEP_CRON` (always on, `*/2 * * * *`), `TELEMETRY_RETENTION_ENABLED`, `_CRON`, `_BATCH_SIZE` and `_SAFETY_LIMIT` (always on, `45 * * * *`, 1000, 200000; private agent heartbeats keep their own cap of 2000000), and the retention days `ALERT_HISTORY_RETENTION_DAYS` (90), `STATUS_PAGE_DELIVERY_RETENTION_DAYS` (30), `PRIVATE_AGENT_HEARTBEAT_RETENTION_DAYS` (7), `PRIVATE_AGENT_JOB_RETENTION_DAYS` (30), `SRE_HEALTH_SNAPSHOT_RETENTION_DAYS`, `SRE_DEPENDENCY_OBSERVATION_RETENTION_DAYS` and `SRE_ALERT_EVENT_RETENTION_DAYS` (90 each) and `MONITOR_GROUP_EVALUATION_RETENTION_DAYS` (14). A cleanup you had switched off now runs. No new environment variable.

### Deprecated

- `NEXT_PUBLIC_BASE_URL` (use `NEXT_PUBLIC_APP_URL`), `NEXTAUTH_SECRET` and `AUTH_SECRET` (use `BETTER_AUTH_SECRET`), `PRIVATE_AGENT_POLL_INTERVAL_MS` (use `PRIVATE_AGENT_RETRY_INTERVAL_MS`) and `STATUS_PAGE_CNAME_TARGET` (derived from `STATUS_PAGE_DOMAIN`) still work but log a warning once and will be removed in a future release. `NEXT_PUBLIC_APP_URL` now takes precedence over `NEXT_PUBLIC_BASE_URL` for the job trigger URL. `app/.env.example` and `worker/.env.example` now list the advanced tunables.

### Fixed
- **Removed members no longer keep incidents.** Removing someone from a project or organization, or leaving one, clears them as assignee and commander of its open incidents and records it on the timeline.
- **Synthetic monitors are not marked down when the execution cluster is unreachable.** If the worker cannot reach the Kubernetes API before it creates a run's Job (connection refused or reset, a timeout, a 401 or a 5xx), the run is put back in the queue as waiting for capacity instead of failing. A synthetic monitor check is skipped rather than recorded as Down, and nothing is billed. The worker logs each case at error level with the tag `[cluster-unavailable]`; a long outage shows as monitors that stop updating, so alert on that log line.
- **Report HTML and trace viewer are built by the worker.** Test runs now write only report data and attachments; the worker builds the report page and trace viewer from its own Playwright before upload. Reports look the same, and no setting changes. A run whose report cannot be built has no report.
- **Deleting a maintenance window that is over.** A completed or cancelled window whose status-page post was still open could not be deleted. Deleting it now resolves the post ("This maintenance is complete." or "This maintenance was cancelled."), notifying subscribers only when the post already notifies them. A scheduled window still has to be cancelled first, and an active one ended first.
- **Maintenance updates and the status-page reconciler no longer race.** An edit that asks to notify subscribers is refused with a conflict when its status-page post was resolved at the same moment, instead of reporting success. The reconciler locks components before incidents, the same order as maintenance edits, so the two cannot deadlock.
- **Jobs list Last Run.** A job that had just passed showed **Last Run: Never** until a reload. Any finished job run, including scheduled runs and runs started in another tab, now refreshes the jobs list and the job's page.
- **Monitor Maintenance tab and location settings.** The Maintenance tab no longer logs a hydration error on reload when a monitor has no windows, and the location settings no longer flash before the page has loaded.
- **Service map with no dependencies.** Services without dependencies were not drawn. They now show in a grid, with a hint and a link to add dependencies.
- **Maintenance shows up without a reload.** A monitor's "In maintenance until …" badge appears once its window starts, and the Maintenance tab lists a window scheduled from a monitor's shortcut, and shows a started window as active, without waiting for the browser cache to expire.
- **AI analysis dialogs explain an empty result.** When the AI provider fails, the monitor, job and k6 analysis dialogs show why instead of "No report available". The maintenance dialog no longer shows "Alerts muted for Unknown" while names load, and a public status page's "Updated" time uses the page's time zone.
- **Pulled configs deploy again when a monitor URL has a timing parameter.** A numeric measurement in a monitor target, such as `first_token_ms=800` or `max_tokens=64`, is no longer masked as a credential, so `supercheck pull` followed by `diff` or `deploy` works. Credential parameters stay masked.
- **Smaller fixes from the regression run.** Jobs ▸ Last Run updates when a run finishes. Quick Create ▸ Service opens the Add service form. The Runs tabs fit on a phone. In the CLI, `test get --include-script` no longer contradicts itself, and `run cancel` on a finished run says so plainly.
- **Playground AI editor.** The AI create dialog no longer crashes the editor with "Illegal value for lineNumber" while a generated script streams in or shrinks.
- **Table dates and saved queries.** Dates in tables read "Nov 23 11:52 AM" to screen readers and when copied, instead of "Nov 2311:52 AM". The saved queries table scrolls inside its dialog instead of cutting off its last columns.
- **Jobs stuck at Running.** A job no longer shows **Running** after its run has ended. When a run failed because the worker could not reach Kubernetes, the job kept its old status, so the header counter and the Jobs list disagreed. Every way a run ends now updates its job, and jobs already stuck at **Running** with no active run are corrected within about a minute. A run that was blocked before it started no longer changes the job's status or its last run time: the job keeps the result of its last run that actually ran, and a job whose only runs were blocked returns to **Pending**. A run that was blocked before it started no longer changes the job's status or its last run time: the job keeps the result of its last run that actually ran, and a job whose only runs were blocked returns to **Pending**.
- **Alert and incident emails.** The AI finding email states the finding, not only its confidence; Slack, Teams, Discord, Telegram and webhooks still get the confidence alone. Status page subscribers are told a maintenance cancelled before it started was cancelled, with no impact row, instead of "[RESOLVED] … This incident has been resolved." Response times read 850 ms, 4.2 s or 4m 19s, and down alerts leave them out. Long inbox previews no longer run into the email's title, and alert and incident emails both end with **Manage notifications**.
- **Small screens and table menus.** The Runs tabs scroll on a phone instead of cutting off the last tab. Every table's **View** menu uses the column names shown in the header ("Created by", "Schedule") instead of internal field names. A missing incident reads "an incident" and no longer shows a raw error line.
- **Self-hosted execution capacity defaults.** With `RUNNING_CAPACITY` and `QUEUED_CAPACITY` unset, a self-hosted app now allows 1 running and 10 queued runs (one worker), the defaults the Compose files and `.env.example` already document. It used to fall back to effectively unlimited capacity (999 running, 9,999 queued), so the header showed `0/999` and runs were admitted beyond what the workers could execute. The bundled Compose files set both variables, so those installs are unchanged. An install that starts the app without them (for example from source or with its own manifests) now gates at 1/10: set `RUNNING_CAPACITY` to your total worker replicas and `QUEUED_CAPACITY` to the queue you want. When only one of the two is set, the other now defaults to 1 running or 10 queued, and a non-numeric value, a `RUNNING_CAPACITY` below 1 or a negative `QUEUED_CAPACITY` falls back to the default. No new environment variable.
- **Readable Delete buttons in light mode.** Delete confirmations for requirements, documents, variables, jobs, connectors, Private Agents and locations showed red text on a red button in the light theme. They now use the standard destructive button.
- **Scheduled maintenance notices can be changed after scheduling.** Whether the automatic start and end notices notify subscribers was fixed at scheduling, so a maintenance scheduled with **Notify subscribers** off had to be deleted and created again. **Edit** on scheduled or in-progress maintenance now has **Notify subscribers when maintenance starts and ends**, saved with the update, and `PATCH /api/maintenance-windows/{id}` takes `notifySubscribers` for a window on a status page. MCP still cannot change status page posts.
- **Playground editor.** `import { test } from '@playwright/test'` no longer shows "Cannot find module". The editor now resolves the bundled Playwright types, so the default templates show no false errors.
- **Reports still being generated.** The report view shows **Generating report…** and waits up to about two minutes instead of saying "Report Not Found". **Reload Report** then checks again in place, so the Playground keeps its run.
- **Dashboard requirements coverage.** The card shows the active project's current counts. Before, a cached value could show "No requirements" or another project's numbers.
- **Maintenance windows.** A one-off window that starts in the past is refused in the dialog with a clear message, instead of being sent and refused by the server.
- **Saved queries and connectors.** **Save query**, **Disable** and **Validate** say why they failed, naming the field, instead of doing nothing.
- **Status page uptime bars.** For components without monitors, bars use the page's time zone, like the incident history. Bars from monitor checks keep UTC days and say so in their tooltip.
- **Alert text.** SSL alerts show a readable status (**Renewed**, **Warning**) and a dated valid-until in every channel. Synthetic monitor alerts no longer show the test id as a Target URL. A single-location monitor reads "down in 1 location", and the password reset email greets the user.
- **Status page incident history follows the page's time zone.** Past incidents are grouped by day in the zone set on the page (UTC when unset), so an evening incident no longer appears under the next day for visitors ahead of that zone.
- **Email polish.** Long incident titles in subjects are cut at a word boundary, status page verification and welcome emails use the page's name, and maintenance emails have a **View maintenance** button.
- **Playground AI fix dialog.** Closing the dialog, or a fix finishing streaming, no longer throws "TextModel got disposed before DiffEditorWidget model got reset" or "Illegal value for lineNumber". The diff models are disposed every time the dialog closes.
- The monitor permissions endpoint resolves the caller's role once instead of once per permission flag.
- **Error reporting (when `SENTRY_DSN` is set).** App error logs are reported as issues, so handled failures alert too. Test run output (Playwright stdout/stderr, failure text, k6 stderr) is never sent to Sentry logs; it stays in your own logs. Self-hosted installs without `SENTRY_DSN` are unchanged.
- **Status page incidents.** A follow-up note posted as **Resolved** no longer moves the incident's end time, an update posted already resolved leaves component status alone, maintenance resolved early keeps its window and ends at the resolution in iCal, and a single-incident subscription to an incident that no longer exists is refused instead of covering the whole page.
- **Custom-domain status pages.** A malformed hostname in the internal route returns 404 instead of an error, and incident links behind several proxies keep the short URL.
- **Queue consumers recover after a Redis failover.** After Redis and Sentinel were replaced, the app and worker stayed up while their queue consumers silently stopped, so runs queued with nothing active. A watchdog now revives them. A consumer that cannot recover within 5 minutes makes `/api/health/live` (app) and `/health/live` (worker) return `503` so Kubernetes restarts the pod; a plain Redis outage never does. Compose health checks use other endpoints, so on Compose restart `app` and `worker` if runs stay queued.
- Super admins can no longer delete a user's project while impersonating that user.
- Session tokens no longer reach server error logs when a database query fails; logs keep only the error name, code and a scrubbed message.
- A malformed invite token on email sign-up answers `INVITE_REQUIRED` instead of a server error, and status page iCal feeds escape stray carriage returns in incident text.
- **Free tools.** The Turnstile hostname list matches exactly, and the DNS check refuses names that point at reserved, platform or Supercheck hostnames.

- **AI Analyze on k6 job runs.** The analysis now reads the run's k6 summary (thresholds, error rate, response times, VUs) instead of reporting that no metrics were provided.
- **AI reports.** The report dialog renders formatted Markdown by default; a Source tab keeps the raw view. Copy and Download still return the raw Markdown.
- **AI triage sees the incident's monitor evidence.** Triage on a new incident found no evidence, because built-in monitor, run and alert evidence was only collected by a full investigation or an evidence brief. Triage now collects it first when none is stored (bounded to 15 seconds, best effort).
- **Status page links honor `STATUS_PAGE_DOMAIN` in cloud mode.** A cloud deployment with its own status page domain showed and routed `<id>.supercheck.io` links, which pointed at another environment. `STATUS_PAGE_DOMAIN` now applies in every mode; unset, cloud still uses `supercheck.io`.
- **Agent results on the run page.** Agent runs on Kubernetes now store their results, so the "Agent results" card shows (the report paths were read as if the run directory were `/tmp`).
- **Single-test run page.** A run of one test shows the test name as its title and "1" tests executed, and no longer shows an empty Job ID card.
- **Custom webhook preview.** The side card shows the URL you typed, without credentials or query string, instead of the placeholder.
- **AI SRE live sources actually query connectors.** An investigation with **Include live sources** now receives the project's connector ids, types, query languages and the service's OTel name, so it no longer guesses ids and queries. A wrong connector id or a query-syntax mistake (including an HTTP 400 or 422 from the backend) is returned as a retryable error with the valid ids instead of marking the connector failed for the run. Copilot chat no longer fails a staged log search outside an investigation (the stage is ignored), lists each service with its OTel name, and is told that a capped or unfiltered sample never proves there were no errors; connector query guidance now includes error-filter examples.
- **Setup wizard no longer ticks steps you jumped past.** Clicking a later step in the list left every earlier step green. A step now shows its check only after you press Continue on it.
- **AI investigation trace shows why a step failed.** A failed step in *How it was investigated* now shows the tool's short, redacted reason (for example a rejected query or a timeout) instead of only "Failed".
- **HTTP request and MCP server monitors keep the URL's case.** The worker lowercased the whole target before sending it, so a case-sensitive path or query value (for example `?from=Hamburg`, a signed URL or a token) reached the server changed and could fail. Only the host is case-insensitive now.
- **Maintenance windows.** A monitor failure that fired inside a window no longer opens an incident when its alert reaches incident triage late (incident triage now checks the window too, behind the worker's own mute); a failure from just before the window still does. Such a failure is also no longer added to a declared incident that lists the monitor. The monitors list shows a **Maintenance** badge next to the real status while a window covers a monitor (also `inMaintenance` on `GET /api/monitors`, and the **Maintenance** status filter now finds it), the results table marks checks made during maintenance, and the dashboard's maintenance count is no longer always zero (the monitor status chart no longer has a Maintenance bar, which would count a monitor twice). The monitor banner shows the end date and time in the window's timezone.
- **Audit log.** Starting an AI triage or investigation (from the app, API, MCP or automatically) and generating or saving a post-mortem are now recorded in the audit log.
- A heartbeat that missed its run during a maintenance window now alerts within about 3 minutes of the window ending, instead of up to one interval later (a day for a daily job).
- Creating a scheduled monitor while Redis is down now fails within about 2 seconds with a retryable `503`, instead of hanging. Heartbeat monitors can still be created.
- Creating an MCP monitor without `config.mcp` (or an AI endpoint preset without a model) now names the missing field.
- Incident pages show the incident title in the browser tab.
- Extending a maintenance window can no longer move its end earlier; use **End now** to finish early.
- Changing a window's days without a weekly or monthly schedule is refused instead of silently ignored.
- Listing maintenance windows for a service also finds windows on the monitors mapped to it.
- MCP `get_incident_timeline` no longer returns investigation evidence, and MCP output hides Discord, Teams and Telegram webhook secrets.
- Paging webhooks now close what they open: a passing job resolves its page instead of opening a new one, Jira Service Management alerts are closed by alias, incident.io receives `firing`/`resolved`, Better Stack receives `alert`/`resolved`, and PagerDuty failures are sent as `critical`. These fixes apply to channels saved before this release too.
- Webhook deliveries are retried on HTTP 429, 5xx and network errors (honouring `Retry-After` up to 10 seconds) and never on other 4xx. A rejected integration key (HTTP 401/403) is no longer retried on later checks and is shown on the channel. When a page fails and an incident opens, the incident message falls back to the project's policy channels, then to its owners and admins.
- The worker image no longer ships JavaScript source map files.
- SSL expiry alerts are suppressed during scheduled maintenance, like other monitor alerts.
- The Playwright trace viewer works again: the retired root service worker no longer controls report pages (one reload clears the old worker in a tab opened before the update).
- A playground run that fails or is cancelled before its report exists now ends the status stream instead of leaving the spinner running.
- HTTP monitors now enforce a total wall-clock timeout per check, so a slowly dripping response can no longer hold a check open past its timeout.
- Runs marked as errors by the stalled-run sweep now send job failure alerts.
- A recovery alert suppressed by scheduled maintenance is now treated as consumed instead of being retried on every later check, and undeliverable recovery alerts stop retrying after a bounded number of checks.
- **Forms that refuse input now say why.** **Next** in the monitor form, **Create token**, **Send Invitation**, **Add Variable** and **Declare incident** name the missing field, and the Playground's **Save** says **Add a title before saving** or **Add a description before saving**. Before, the button was disabled or nothing happened, with no reason.
- **Project setup on a new project.** The setup opened by **Create and set up** no longer reads **Setup is open in another tab** on its first load. Before, the page kept a lock while it switched to the new project.
- **A silent Private Agent in the connector form.** The agent picker shows an agent that stopped sending heartbeats as **disconnected**, as the Private Agents page does. Before, it showed the agent's last stored status.
- **Incident Trends.** In **Most affected services**, each service has its own row and a long name is shortened with the full name in the tooltip, and the **Resolved** card caption is no longer cut off.
- **Editing an incident from an old copy.** A save from a page loaded before someone else's change is refused with **This incident was changed by someone else. Refresh and try again.**, instead of overwriting the newer title, severity or service.
- **Synthetic monitor reports.** Every synthetic check links its report, including passing checks. Before, only failed checks had the report button.
- **Project names.** A project name may use letters of any language, such as **Café**, and an emoji or a symbol such as `<` is refused with a message naming the allowed characters. The API applies the same rule. Before, the dialog refused non-English letters and the API accepted any character.
- **Connecting an app or the CLI.** The MCP consent screen and the CLI device approval preselect the project you are working in. Before, they preselected the Default Project, so approving without checking connected the wrong project.
- **Timestamps.** Lists, tooltips and incident timelines show one format with the time zone, such as **Nov 28, 2026, 6:00 PM UTC**. Before, some showed a date and time without the zone or in another style.

## [1.6.0] - 2026-11-05

This release adds incident watchers, a per-project notification policy, an AI-assisted incident workflow and MCP tools that act on incidents. It also includes a database hardening pass that must be applied before you upgrade.

### Upgrade notes

Read [Upgrade](https://supercheck.io/docs/app/deployment/self-hosted#upgrade) before upgrading a self-hosted installation.

- **Database migrations.** Apply migrations `0047` to `0058` before you update the app and the worker.
  - `0053` converts every timestamp column to `timestamptz` and rebuilds the indexes on those columns, locking each table while it does. Plan a maintenance window on large installations. The migration stops, instead of guessing, if the database holds data and its `TimeZone` is not UTC.
  - `0056` drops `plan_limits.sso_enabled` and the legacy `status_page_subscribers.webhook_secret` and `unsubscribe_token` columns. Before it runs, the migrator encrypts any plaintext webhook secret with `SECRET_ENCRYPTION_KEY`, so nothing needs rotating; keep the key the app already uses, or the upgrade stops and rolls back. Unsubscribe links in emails sent before 1.6.0 stop working; every new email carries a signed link. The previous release still reads the dropped columns, so upgrade with workers stopped or in a short window, and don't roll back the image afterwards.
  - `0057` and `0058` add the incident watcher and notification policy tables.
- **Migration command.** `db-migrate.js` (`npm run db:migrate`) refuses to run unless `DATABASE_URL` or `DB_HOST` is set, instead of defaulting to `localhost:5432`.
- **New optional settings.** `APP_HOST_PORT` and `RUSTFS_HOST_PORT` change the host ports the app and RustFS publish on. `install.sh` and `backup.sh --restore` follow them.
- **MCP scopes.** Clients can request the new optional scopes `mcp:incidents:write` and `mcp:sre`. Existing connections stay read-only until the user approves the new scopes.
- **Reports origin removed.** The optional `REPORTS_ORIGIN` setting and `POST /api/report-urls` are gone, and report HTML is served from the app origin again. Remove `REPORTS_ORIGIN` from your environment, and remove any DNS, TLS or proxy routing you added for that host, which would otherwise serve the full app.
- **Diagnostic queries.** Saving a PromQL, LogQL or TraceQL query now rejects a free-text parameter outside quotes and a pattern that accepts any value. Add a pattern, enum or allowlist, or quote the placeholder. Existing queries are not rewritten, and at run time they accept plain tokens only.
- **Monitor targets.** Creating an HTTP, website, ping or port monitor, or changing its target or type, returns 400 when the target is a private, loopback or reserved address, including a hostname that resolves to one. Set `ALLOW_INTERNAL_TARGETS=true` on both the app and the worker to allow them. Existing monitors keep running.

### Added

- **Incident watchers.** Watch an incident to receive its notes and severity changes by email. Viewers can watch too.
- **Default notification policy** for each project: the channels used for incidents, email to service owners for SEV1 and SEV2, and an optional reminder when an incident is still unacknowledged.
- **Post to status page** from the incident timeline, for incidents linked to a status page incident.
- **Incident Copilot** opens in a side drawer on the incident page. AI drafts the customer-facing status update and a recovery-aware resolution note for you to review.
- **Automatic investigation**, off by default: SEV1 and SEV2 incidents get a full investigation, SEV3 and SEV4 a triage. A failed run is retried on a later trigger, up to three attempts per incident.
- **MCP incident tools.** `assign_incident`, `acknowledge_incident` and `resolve_incident` (scope `mcp:incidents:write`), and `triage_incident`, `investigate_incident` and `generate_incident_brief` (scope `mcp:sre`). Every call is checked against the user's current role.
- **Organization deletion.** Owners can delete their organization, and super admins can delete a user's sole-member organizations. Both remove the projects, data and stored files.
- **Telemetry retention.** Operational telemetry, such as Private Agent heartbeats and service health snapshots, is purged on a schedule set by `*_RETENTION_DAYS` settings (for example `PRIVATE_AGENT_HEARTBEAT_RETENTION_DAYS`). Incident history and chat are never purged.

### Changed

- Permission failures return 403 instead of 401 when the caller is signed in but not permitted, including the realtime queue and test status streams.
- Requirement coverage is calculated per test, from each test's own result in a job run.
- The runs table's **Triggered by** column shows the schedule in plain words for scheduled runs (for example "Every 4 hours"), and the key name and its owner for API runs.
- Job failure alerts are sent once per run and channel, even when runs complete at the same time.
- Uploaded avatars are converted to a 256 px WebP image.
- The run report fits the window height.

### Fixed

- **Database integrity.** Foreign keys have explicit delete rules, missing indexes were added and redundant ones dropped, relationships and tenant columns are enforced, and status and type columns accept known values only.
- **Status page subscribers.** Verification tokens are hashed, webhook secrets are stored encrypted, and unsubscribe links use signed tokens.
- **Accounts.** Suspended accounts are rejected on every session path, and the verify-key, status page upload and extension sign-in routes are rate limited.
- A Playwright run is no longer executed again when only saving its result fails.
- The recorder asks before replacing unsaved changes in the Playground editor.
- MCP client registration and MCP requests no longer fail with a server error.
- AI test-fix requests with a malformed body return 400 instead of 500.
- MCP endpoint URLs that contain a key are stored encrypted.
- Status page incident emails are sent when no encryption key is configured.
- Monitor alerts are no longer lost when an internal check briefly fails; the check cycle is retried instead of aborted.

## [1.5.0] - 2026-10-30

This release turns alerts and incidents into one flow (a failing monitor or job opens an incident, and recovery resolves it), adds incident assignment, acknowledgement and structured AI investigations, and extends AI SRE with more connectors. It also adds account avatars, an optional cookieless reports origin, a one-command self-hosted upgrade with backups, and a broad round of security, tenancy and correctness fixes.

### Upgrade notes

Read [Upgrade](https://supercheck.io/docs/app/deployment/self-hosted#upgrade) before upgrading a self-hosted installation.

- **Required secrets.** `docker-compose.yml` no longer falls back to built-in values for `DB_PASSWORD`, `REDIS_PASSWORD` and `BETTER_AUTH_SECRET` (and `docker-compose-external.yml` requires `BETTER_AUTH_SECRET`). Installer-created `.env` files already have them. If yours does not, Compose refuses to start and names the missing key: restore the `.env` you installed with, and never generate new values for an existing install.
- **Database TLS.** `sslmode` in `DATABASE_URL` is now honoured by the app, migrations and the worker. `require`, `verify-ca` and `verify-full` connect with a verified certificate, and `allow` and `prefer` try TLS first. An external PostgreSQL with a private certificate authority needs that CA trusted in the containers.
- **Image pins.** The bundled PostgreSQL and Redis images are pinned to `postgres:18.6` and `redis:8.10`, the versions the floating `18` and `8` tags pointed to.
- **Upgrading from v1.4.0.** Download the 1.5.0 `install.sh` and run `sudo bash install.sh --upgrade` on the server; it upgrades installer-created v1.4.0 installations directly. Installations from releases before 1.4.0 must first move from MinIO to RustFS (see 1.4.0).
- **Database migrations.** Apply migrations `0043` to `0046` before updating the app; older app versions ignore the new columns. `0044` deletes every external connector of a removed type (see Removed) and, through cascades, its credentials, service links, integration bindings and diagnostic queries. `0045` adds `runs.triggered_by_user_id` and builds an index without `CONCURRENTLY`, so writes to `runs` block briefly.
- **Deploy order.** Deploy the app before or together with the worker: an older app rejects the worker's new incident-recovery signal, so auto-resolve from recovery only starts once the app is updated, and Teams webhook rules are validated by both.
- **Effective project role is the lower of the org role and the project role.** One shared rule now applies to the dashboard, project-id routes, CLI tokens and run cancellation. A user demoted at the project level (for example org project editor, project viewer) is now a viewer on the dashboard too, and a project role higher than the org role no longer grants more than the org role anywhere. Org owners, org admins and super admins are not capped. Review project roles before upgrading.
- **Trigger keys follow their owner.** `POST /api/jobs/{id}/trigger` now returns 403 when the key's owner no longer has `job:trigger` on the job's project (demoted, removed, or the job has no project). Trigger keys and CLI tokens created with an expiring CLI token now expire with it.
- **Investigation Map removed.** `/copilot/evidence-graph` and its entry points are gone; cited evidence, linked alerts and similar incidents are on the incident page and dependencies are on the service page.
- **Removed connector types.** AI SRE connectors of type `opentelemetry`, `slack`, `teams`, `webhook`, `kafka`, `rabbitmq`, `appdynamics`, `postgresql`, `mysql`, `mongodb`, `redis` and `clickhouse` are removed, and migration `0044` deletes existing ones. Slack, Teams and webhook notification channels are unchanged. Diagnostic queries of type `sql` are no longer supported either.
- **Private Agents.** Upgrade Private Agents to the latest version: agents now report the connector types they support, and a job for a type an older agent does not support is refused with `private_agent_outdated` instead of jamming its queue.
- **Alerts moved.** `/alerts` and `/incidents?tab=alerts` redirect to `/notifications?tab=history`, and the dashboard `GET /api/dashboard` returns `jobs.failedRuns7d` instead of `recentFailures`.
- **Incident resolve needs a summary.** Resolving an incident requires a resolution summary; the REST resolve route still accepts `comment` for it.
- **Internal targets.** `ALLOW_INTERNAL_TARGETS` now opts in only when set to exactly `true`; before, `false` switched the guard off. Ping and port monitors on self-hosted Compose workers refuse hosts that resolve to a private address unless it is `true`.
- **k3s execution egress.** `setup-k3s.sh` now blocks the mail ports (25, 465, 587, 2525) and the host's Kubernetes control ports, and limits DNS to CoreDNS. `install.sh --upgrade` re-runs it (manual updates run it as in the guide); `EXECUTION_DNS_NAMESERVERS` also needs a matching rule in the execution egress policy.
- **Scheduled k6 jobs** must have exactly one test, and scripts whose literal options exceed 1000 VUs or 60 minutes are rejected before running.
- **New optional settings.** `REPORTS_ORIGIN` serves report HTML from a separate cookieless origin (unset keeps the current behaviour; it needs its own DNS and TLS and routing to the app). `SRE_DAILY_TOKEN_LIMIT_PER_ORG` caps AI SRE tokens per organization per day (default 2,000,000, `0` disables). `MAX_MONITOR_NOTIFICATION_CHANNELS` (default 10) is now also enforced on `POST /api/monitors/{id}/notifications`. `DB_BIND_ADDR`, `REDIS_BIND_ADDR` and `RUSTFS_BIND_ADDR` are described under Added.

### Added

- **Alerts open and resolve incidents.** A failing monitor or job opens one incident, later failures from the same source join it, and it resolves on its own when the source recovers (unless someone acknowledged it); a failure within 30 minutes reopens the same incident. Per monitor and job, `incidentEnabled` (default on), `incidentSeverity` (auto or `sev1` to `sev4`) and `autoResolveIncident` (default on) are available in the app, API, CLI config and OpenAPI. `GET /api/alerts/history` returns the linked `incident`, and incident responses carry a `statusLabel` (Triggered, Acknowledged, Investigating, Fixing, Monitoring, Resolved) while filters still take stored values.
- **Incident ownership.** Incidents have an assignee, an optional commander and an acknowledgement, with `POST /api/sre/incidents/{id}/assign` and `/acknowledge`, an `assignee` list filter, and a required resolution summary (pre-filled from the AI root cause). The incident list defaults to Active, with Assigned to me, Unassigned and All; open, assign, acknowledge, AI finding and resolve notify through the channels of the monitor or job that raised the alert. The assignee, the commander and a previous assignee also get a direct email when someone else changes the incident (at most once per 10 minutes for alert-driven changes).
- **Structured AI investigations.** An investigation returns a conclusion, confidence or an explicit Inconclusive outcome, ranked hypotheses with the evidence they cite, and next checks. Resolved incidents of the same project from the last 180 days appear as similar incidents. Right/Wrong feedback with an optional note, "Re-run with my note", and an editable post-mortem draft with Markdown export are on the incident page, whose investigation sheet has Analysis, Evidence, Brief, Similar and Post-mortem tabs.
- **More AI SRE connectors.** Jaeger, New Relic, Splunk, Google Cloud and Azure Monitor connectors give read-only live evidence search, directly or through a Private Agent. An MCP evidence connector runs only through a Private Agent: an admin discovers the server's tools and allowlists them, and investigations call only those, with output redacted and treated as untrusted.
- **Delivery history** is a tab on Notifications; a sent failure without an incident has an **Open incident** action. The sidebar groups pages under **Respond** (Dashboard, Incidents, Copilot, Services) and **Communicate** (Status Pages, Notifications).
- **Account dialog** replaces the Source code and Connected apps menu items: edit your name, upload or remove a profile photo (`POST` and `DELETE /api/users/me/avatar`: PNG, JPEG or WebP up to 2 MB), pick one of 24 preset avatars (`PUT /api/users/me/avatar`; everyone without a photo gets a default), see Connected apps when MCP is enabled, and **Leave organization** (moved from the profile menu). Profile photos from GitHub and Google sign-in show in tables.
- **Created by and Triggered by columns** on list tables. Runs record who triggered them: the user for manual and CLI runs, the trigger key name for trigger-key runs, or Schedule; older runs show Unknown. Runs, tests, jobs, monitors, requirements, variables and notification channels return the creator's name and image.
- **Optional cookieless reports origin.** With `REPORTS_ORIGIN` set, report HTML is served from that origin through signed, one-hour URLs from `POST /api/report-urls`, so generated report scripts never run on the app origin.
- List tables size their page to the window so pages do not scroll (Rows per page offers the fitted size plus 10, 25, 50 and 100); the dashboard's Needs attention is two bar charts (failed runs in the last 7 days by trigger, open incidents by severity) with live incident counts, and the Playground fills the window height.
- Organization and Super Admin settings put their tabs in the page header and use fit-to-window tables; CLI tokens are a table.
- MCP `list_incidents` and `get_incident` return assignee, commander, acknowledgement and resolution summary, and `get_incident` also returns `alertCount`. `get_job` and `get_monitor` return the incident settings, never the channels. The CLI gains matching incident, analytics, variable file, CLI token and project commands (see the CLI changelog).
- The self-hosted installer measures free disk where Docker stores data, prompts whenever a terminal is available (including when output is piped), and in public mode warns about DNS that points elsewhere, a blocking `ufw` firewall, and HTTPS not answering after install. The `ufw` check understands port lists, ranges, application profiles, interface-scoped and IPv6 rules, and first-match order.
- `PATCH /api/tests/{id}/tags` and `PATCH /api/monitors/{id}/tags` add and remove individual tags atomically (`{"add": [...], "remove": [...]}`), so concurrent tag changes are not lost. `POST` (replace) and `DELETE` (clear) are unchanged.
- The requirements API accepts `"priority": null` to clear a requirement's priority.
- `sudo bash install.sh --upgrade [--version X]` upgrades an existing installation in one step: it checks the checkout, dumps the database, keeps a copy of `.env`, checks out the release, refreshes the sandbox, imports the worker image and restarts with a health check, then removes the previous release's app and worker images (going back means restoring a backup taken on that release, which pulls its images again). `--version X` on an existing installation now points to `--upgrade` for a newer release and to `backup.sh --restore` for an older one.
- `deploy/docker/backup.sh` backs up the database, stored files, HTTPS certificates and `.env`, and `backup.sh --restore DIR` restores them onto the same release after confirmation.
- Opt-in `compose.dns01.yml` issues a wildcard certificate for status-page subdomains through a DNS-01 challenge.
- `DB_BIND_ADDR`, `REDIS_BIND_ADDR` and `RUSTFS_BIND_ADDR` in `.env` publish PostgreSQL, Redis and RustFS for remote workers without editing the Compose file.

### Changed

- Every email uses one layout (wordmark, dark header, one button colour, details table). The team incident email carries the event message, an incident details table and an open-incident button, and Slack, Teams, Discord and Telegram incident messages use Slack attachments, Teams Adaptive Cards, Discord embeds and readable Telegram text instead of one plain line.
- People are shown the same way everywhere with a shared avatar and name cell: photo or preset avatar, otherwise two-letter initials on a per-person colour, with the email in a tooltip. Dense columns (audit log user, CLI token and trigger key "Created by", incident assignee) show the avatar only, and dates use one compact cell with the full timestamp on hover.
- The incident detail page has one scroll, a single **Details** card and one Resolve action. AI reports render as formatted text with only http(s) links.
- Copilot chat (`/api/sre/chat/assistant-ui`) is no longer available during the trial, like the other chat, evidence brief and post-mortem routes.
- `POST /api/sre/investigate` returns 403 when `useLiveConnectors` is true and the caller lacks `sre_connector:investigate`, instead of silently dropping it.
- Synthetic monitors cannot run more often than every 5 minutes through the API and CLI, matching the form.
- Stored k6 console output keeps its start and its end, so threshold and error lines survive. Dashboard Browser minutes, Job status, Job activity and 30-day run counts count Playwright job runs only; k6 stays on the k6 cards.
- Docs are synced with the app and use one page layout; the docs site opens in light mode.

### Fixed

- **Monitors and alerts.**
  - Monitor checks skipped because no worker is live in any expected location (such as during a deployment rollout) are no longer recorded as Down, for scheduled and immediate runs. With `MISSING_CYCLE_CLOSURE_ENABLED=true`, regions skipped at enqueue no longer get synthetic Down rows at the cycle deadline, and the deadline for synthetic checks no longer uses the 30 s HTTP default.
  - Multi-location monitors send their first failure alert on the threshold cycle after `pending`, not one cycle later; the first failure alert no longer waits five checks after a skipped pending observation.
  - A failed result save now retries the job without re-running the check, and partial email delivery is no longer re-sent up to five times. SMTP sends the rendered subject, Telegram alerts for names with `_` or `*` are delivered, and Discord and Teams cards no longer drop content. k6 timeouts can trigger the job timeout alert.
  - Alerts for user-cancelled job runs are no longer sent and do not count in failure streaks.
  - Editing a monitor keeps settings the form does not show (timeouts, retry strategy, Playwright options, website method, regions) and a custom check interval set through the CLI or API. Names, request bodies, keywords, headers and credentials are saved exactly as entered. Monitor charts never round uptime up to 100% and show failed checks as gaps instead of 0 ms. Viewers opening a monitor's edit page are taken to its details.
  - Monitor and job write paths accept only allowlisted fields, check that a synthetic monitor's test belongs to the project, apply one alert-config normaliser (recovery alerts default on, thresholds 1 to 100), and validate job cron expressions in one place.
  - A scheduled check for a deleted monitor removes its leftover repeatable schedule.
- **Incidents and AI SRE.**
  - Incident snapshots keep the failure that opened them, so an older incident no longer shows a newer failure's message, severity and time; a failure that returns after recovery is noted as such, and a failure that fired before automatic recovery no longer reopens the incident.
  - Investigation runs left `running` by a lost process are failed after 5 minutes so a retry no longer returns 409. The evidence brief no longer flips a resolved incident back to investigating.
  - The incident list is capped at 500 with a note, and assign, acknowledge, resolve and update are limited to 30 per minute per user and incident (429 with `Retry-After`).
  - `POST /api/alerts/history` now requires `monitor:manage` and `sre_incident:update`, and its `monitorId` or `jobId` must belong to the caller's project.
  - SRE routes no longer return raw error messages to clients, an oversized Copilot message returns 413, and chat history is trimmed to fit. A Private Agent result that fails schema validation fails its job instead of being leased again.
  - Private Agent leasing skips disabled connectors and jobs queued longer than 10 minutes, registering or disabling org-wide Private Agents needs an org-level permission, and evidence is redacted when stored.
  - AI SRE investigations that fail or are cancelled no longer count toward the trial allowance.
- **Jobs and runs.**
  - `POST /api/jobs/run` runs the job's saved tests (the request `tests` field no longer decides), and `GET /api/executions/running` needs run view permission and is scoped to the caller's project. The trigger route no longer refuses jobs whose status is `error`, and new jobs always start `pending`.
  - The scheduler advances the next run on skipped ticks, removes schedules of deleted projects and cleared jobs, and records one `blocked` run per blocked period. A job's status follows its latest run, and runs queued for 30 minutes with no queue entry are recovered.
  - The Runs page loads up to 1000 runs, shows queued, cancelled and blocked runs correctly and says when the list is truncated. The job edit page detects concurrent edits and fills the full width again.
  - Report and asset files stream and support Range requests (video seeking and Safari playback work), and S3 responses default to private caching.
  - Scheduled k6 jobs are validated like manual runs, a k6 process that exits before writing a summary is recorded as an execution error, and the k6 report viewer no longer hangs on "Reconnecting".
- **Tests, Playground and AI.**
  - AI Fix finds the report for Playwright tests (it looked under the test id instead of the run id) and no longer opens an empty dialog. AI Fix and AI Create show a cut-off or failed generation as an error instead of success, and AI routes return 429 when rate limited.
  - A cancelled run's status stream can no longer overwrite the next run; a run whose report never arrives ends as failed after 15 minutes. The editor asks before you leave with unsaved changes.
  - `PUT` and `PATCH /api/tests/{id}` check the request origin for browser sessions, validate title and description, and are scoped by project. Test search is case-insensitive with literal `%` and `_`.
  - Requirements: linking or unlinking tests recomputes coverage status, uploaded documents are checked by magic bytes and removed when extraction fails, and bulk delete validates IDs.
  - AI features (test creation and repair, job, k6 and monitor analysis) no longer use an AI credit when the provider fails, returns nothing, or the request is cancelled before any output; credits are reserved before the call, so the limit holds under parallel requests.
- **Status pages.** Webhook and Slack failures count once per delivery, a successful test or resubscribe clears quarantine, deleting a component or incident no longer widens a scoped subscriber to all, and the public components payload no longer includes monitor names, ids or status. Public pages fail loudly instead of showing "All Systems Operational" when data fails to load, list every unresolved incident above the components and let open incidents set the banner, apply custom background, font and border colours, and show maintenance windows. Unverified custom-domain reservations are released after 7 days.
- **Organization admin and notifications.** Members and CLI tokens list hides actions the server would refuse, renaming a CLI token to a name in use and a duplicate project slug return 409, and project updates and deletes are audited. Teams URLs are validated against the hosts the worker sends to (Power Automate URLs can be saved; `outlook.office.com` and `*.azurewebsites.net` are rejected at save), notification test sends are limited to 20 per 10 minutes, and Slack, Discord, Teams and Telegram messages go through DNS-pinned public fetch. Failed sends show their reason in Delivery history.
- **UI.** Lists show an error with Retry instead of an empty list when a load fails, and note when the API cap is reached. The status page preview shows uptime again, a project role above the member's organization role is no longer saved and silently capped, and the invitation member cap, pending-invitation usage count and spending percentage are corrected.
- `PUT /api/jobs/{id}` accepts an `alertConfig` without `enabled`, `notificationProviders`, `alertOnFailure` or the thresholds, so a job pulled and deployed by the CLI can be updated. The job in the URL is always the one updated, even if the body carries another `jobId`.
- `PUT /api/jobs/{id}` keeps any `alertConfig` field the request omits at its stored value (for example `alertOnFailure: false`); create defaults apply only when no alert config is stored.
- `POST /api/cli/project-config/deploy` rejects more than 500 notification providers or SRE bindings per request.
- MCP `list_runs` returns the newest runs first (ordered by creation time, cursor format unchanged), and `get_monitor` reports the monitor's configured locations with `locationStrategy` and `locationThreshold`. `list_incidents` accepts `severity`, and `list_tests` accepts `type`, `priority` and `search`.
- `POST` and `PATCH` on `/api/tests/{id}/tags` and `/api/monitors/{id}/tags` return 400 instead of 500 when a tag is deleted between validation and insert. Test tag changes are audited like monitor tag changes.
- MCP requests that stall while uploading their body now fail with 408 after 15 seconds and release their concurrency slots.
- A queued trial run is no longer failed when only another run's in-flight reservation puts it over the allowance; it stays queued until that run settles. An expired trial entitlement now counts as having no remaining allowance, as in the worker. Trial allowance checks before queueing subtract runs that are still in flight, matching worker admission.
- Usage alert emails at the warning thresholds follow the user's alert toggles; the limit-reached email is always sent. A trial reminder whose delivery succeeded but whose sent-marker write failed transiently is no longer resent.
- Incident analytics charts, the sidebar's outline menu button and the response-time chart's tooltip cursor use valid colors (the `hsl()` wrappers around oklch tokens are removed).
- A run decrypts only the project secrets its script uses, so one unreadable secret no longer fails every run in the project. A run that uses an unreadable secret fails with `422 VARIABLES_UNRESOLVED` naming the key.
- Renaming a variable to an existing key returns the same error as creating it, variable updates and deletes are scoped to their project, and cached decrypted secrets are cleared after a save so the edit dialog cannot write back an old value.
- Self-hosting: the Postgres healthcheck uses the configured user, the worker's ineffective restart policy is removed so it comes back after a reboot, and `setup-k3s.sh` adds a changed host IP to the k3s API certificate on re-run.

### Security

- Secret values are scrubbed from Playwright and k6 plain-text report files (HTML, JSON, text, Markdown, XML; plain, Base64, URL-encoded, JSON- and HTML-escaped forms) before upload. Traces, screenshots, videos and data embedded in the Playwright HTML report are not scrubbed.
- Variable create, update, delete, secret conversion and secret reveal are recorded in the audit log (keys only, never values). The variable edit dialog no longer decrypts a secret when it opens.
- Worker: `fast-uri` override raised to 3.1.9 (GHSA-w74x-v6f9-j3xg and related advisories in the build tooling chain); recorder dev dependencies refreshed. `npm audit` reports 0 vulnerabilities for app, worker, recorder, docs and cli.
- Accounts and credentials: a suspended approver can no longer mint a CLI key through device login, session auth honours `banExpires`, and a CLI token cannot create a CLI token or trigger key that outlives it. Only a token's owner can re-enable it. Removing a member or leaving an organization disables their trigger keys. Deleted projects no longer resolve for CLI tokens and no longer count toward limits.
- Admin and invitations: the sole owner of an organization with other members and the last super admin cannot be deleted or demoted, unban is audited, cancelling an invitation is guarded against a concurrent accept, and notification test emails are limited to the caller or organization members with a per-user rate limit.
- Ping, TCP/UDP port and website SSL monitor probes resolve the host once and connect to that address, and refuse hosts that resolve to a private address.
- Profile updates are checked server-side: name and image changes are refused while impersonating, and `image` may only be unchanged, null, or the user's own avatar route, so arbitrary URLs are never loaded by other users' browsers. Avatar objects are pruned on replace, removal and user deletion.
- Private Agents block more cloud metadata endpoints (AWS IPv6, Alibaba, Azure, Oracle) and NAT64, 6to4 and IPv4-compatible IPv6 forms, cap connector responses at 10 MB, and cannot have their token rotated while impersonating; jobs whose connector moved to another agent, organization or project are failed so the old agent never receives the credential.
- The investigation prompt fences the incident title and stored evidence as untrusted text.
- Generated report documents get a sandbox CSP unless loaded in the in-app viewer.

### Removed

- The Investigation Map and its entry points; see Upgrade notes.
- AI SRE connector types that cannot be searched (`opentelemetry`, `slack`, `teams`, `webhook`, `kafka`, `rabbitmq`, `appdynamics`, `postgresql`, `mysql`, `mongodb`, `redis`, `clickhouse`) and the `sql` diagnostic query type. A stored connector of another unsupported type is blocked by validation and never sent anywhere.
- The Signals view on Incidents, and the Alerts section on the dashboard.

### Recorder

- Settings are simpler: one **Sign in to Supercheck** button, with the self-hosted instance URL and API key under collapsible sections and no hostnames shown. The help popover is regrouped as Record, Inspect and Code.
- `https://supercheck.io` is no longer a trusted origin for the extension; it is the marketing and docs site.
- Saving hands the recorded code to the Playground the recorder was opened from, keeps the recording if the hand-off fails, and sends it only to the recorded Supercheck origin with an acknowledgement. The key is stored in local storage (existing synced keys migrate), at most five keys stay enabled, and auto-connect no longer overwrites a saved self-hosted instance.
- The unused direct "Save to Supercheck" surface is removed.

## [1.4.0] - 2026-10-26

This release replaces the bundled MinIO storage with RustFS, adds a read-only MCP server, opens requirements and status pages to the API and CLI, makes automatic AI SRE triage opt-in, and hardens authentication, status pages and run cancellation. [CLI 0.4.0](cli/CHANGELOG.md) ships alongside it and needs this server version for its requirements, status page and monitor tag commands.

### Upgrade notes

Read these before upgrading a self-hosted installation.

- **Breaking: storage moves from MinIO to RustFS.** The bundled storage service is now RustFS (`rustfs`, volume `rustfs-data`), because MinIO no longer publishes container images. Run `deploy/docker/migrate-minio-to-rustfs.sh` before upgrading; see [Upgrading from MinIO](https://supercheck.io/docs/app/deployment/self-hosted#upgrading-from-minio-breaking). `docker-compose.yml` and `docker-compose-external.yml` no longer fall back to `minioadmin` and require `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (`docker-compose-local.yml` keeps its public, development-only defaults). The RustFS admin console is disabled and port 9001 is no longer published.
- **Breaking: Slack and Teams incident commands are removed.** Inbound commands, bot replies and the optional collaboration Compose overlay are gone; responders use the dashboard or the CLI. Remove `-f docker-compose-collaboration.yml` from your Compose commands. Ordinary Slack and Teams notifications and existing incident data are unchanged.
- **Breaking: automatic AI SRE triage is opt-in.** Alerts still appear as signals, and responders open incidents and run investigations manually. To keep automatic triage, set `SRE_AUTOMATION_ENABLED=true` in both the app and the worker. `SRE_ENABLED=false` turns AI SRE off entirely. These two settings replace the older per-workflow opt-out flags; remove those.
- **Database migrations.** Apply migrations `0024` to `0039` before updating the app and worker images. The app applies `0035` (an additive `invitation.created_at` column) itself at startup.
- **Remote workers** now require `REDIS_PASSWORD`.
- **Encryption key.** A placeholder `CHANGE_THIS`-style `SECRET_ENCRYPTION_KEY` is still accepted, so stored secrets stay readable, but the app and worker log a warning: anyone who knows the placeholder can decrypt stored variables and connector credentials. Set a real key (`openssl rand -hex 32`) and then re-enter those values, because they cannot be decrypted with the new key. New installs generate one with `./init-secrets.sh`. `.env.example` now documents this key instead of the unused `VARIABLES_ENCRYPTION_KEY` and `CREDENTIAL_ENCRYPTION_KEY`.
- **Playwright 1.64.0.** Hidden-iframe elements now count as hidden, `Locator.ariaRef()` is removed in favor of `ariaSnapshot()`, and `videosPath`/`videoSize` are replaced by `recordVideo`. Worker Firefox pins `screen` to 1280×720, so saved tests that override the viewport must also set a matching `screen` for screen-sensitive checks.
- **Log hygiene.** Before this release, a sign-in, sign-up or password form submitted before the page finished loading sent the email and password in the URL. If you run a reverse proxy or log shipper, consider purging old logs containing `/sign-in?email=` or `/reset-password?...password=`.
- **Keys created during impersonation.** CLI tokens, recorder keys and job trigger keys created while a super admin was impersonating a user before this release remain valid. Match `impersonation_start`/`impersonation_end` windows in the audit log against `cli_token_created`, `device_authorization_approved` and `api_key_created` events, then review CLI tokens, job API keys, recorder keys and Private Agents for that period and revoke anything you did not intend. Recorder-key creation has no audit event, only an application log.
- **Status page notifications** are delivered at least once; receivers should deduplicate by update ID. Webhook subscribers must now answer a single-use ownership challenge; existing subscriptions are grandfathered.

### Added

- **MCP server (off by default).** A remote, read-only MCP server at `/api/mcp` lets AI tools such as Claude, Cursor and VS Code read one project you choose: tests, jobs, runs, monitors, incidents, requirements, status pages, services, variable names and types (never values) and AI SRE investigations. Scripts and alert settings are excluded and credentials are redacted. `list_runs` filters by `status` and `jobId`, and `list_incidents` by `status`. Apps sign in with OAuth 2.1 and can be disconnected under **Connected apps**; access is re-checked on every call, so a disconnect, removal from the organization or a ban takes effect immediately (removal from only the project leaves read-only viewer access). Each connection is limited to 300 requests a minute, 4 at a time and 20 calls per batch. Set `MCP_SERVER_ENABLED=true` to turn it on (migration `0036`; `BETTER_AUTH_URL` must be the public HTTPS URL). `MCP_DYNAMIC_CLIENT_REGISTRATION=false` accepts only apps that identify themselves with a Client ID Metadata Document. See the [MCP docs](https://supercheck.io/docs/mcp).
- **Requirements, status page and tag API.** With a CLI token, requirements can be created, updated, deleted, linked to tests and exported as CSV (`/api/requirements`). Status pages can be created and updated, including publishing and archiving, with their components (`/api/status-pages`); the server always assigns the subdomain. Monitor tags can be read and assigned (`/api/monitors/{id}/tags`), and `GET /api/monitors` returns each monitor's tags. Test `priority` is validated (`low`, `medium`, `high`) and `GET /api/tests` filters by it. Dashboard actions and the API share one implementation, so the same checks apply to both.
- **Browser sign-in for the CLI.** `supercheck login` can approve a short code in the browser instead of copying a token. Off by default on self-hosted installs; set `DEVICE_AUTH_ENABLED=true` and run migration `0032_device_authorizations.sql`.
- **One-command self-hosted install.** `deploy/docker/install.sh` takes a fresh Ubuntu or Debian server to a verified install: preflight checks, prerequisites, secrets, the gVisor sandbox, image warm-up (so the first test run does not time out) and a health check, with `--local`, `--domain`, `--yes` and `--dry-run` for unattended use. It is safe to re-run and never regenerates secrets.
- **Status pages.** Scheduled maintenance (with monitor alert suppression), opt-in automatic outage and recovery incidents, webhook secret rotation, links from AI SRE incidents to public updates, recorded delivery attempts with retries and a retry action, and clearer custom-domain DNS guidance (migration `0030`).
- **Free trial (Supercheck Cloud).** New Cloud organizations start with a free trial. Self-hosted installs have no trial.
- **Playwright templates.** Four opt-in templates: diagnostics, passkeys, experimental Chromium WebMCP and job-scoped test locks.
- **AI providers.** DeepSeek V4.1 Flash is available as an optional provider.

### Changed

- **Status page health.** Component health follows linked monitors, and uptime is calculated from observed checks. Incident updates notify subscribers with the update's own content, scoped to their chosen components and incidents. System-generated incident and maintenance text uses the page language.
- **Copilot.** General and incident chat share one dedicated screen, and the AI SRE popup is removed; support chat remains available. A new chat keeps its incident context. Authorized live sources are on by default in the UI and both chat APIs; API callers can send `useLiveConnectorTools=false`. General-chat connector results stay temporary; incident results are saved.
- **AI SRE.** Manual AI SRE is enabled whenever an AI provider is configured. Investigations include stored evidence of every type, including evidence from connectors that are now disabled. Correlation and staged evidence no longer need separate deployment flags; live connector access still requires authorization and consent.
- **AI providers.** GPT-6 Luna is the default model.
- **Self-hosted Compose.** One main Compose file with optional `https` and `private-agent` profiles. HTTP evaluation binds to localhost; use HTTPS or SSH forwarding for remote access. Existing HTTPS commands keep working through a compatibility file, and remote and Cloud-connected Private Agents keep their standalone setup. `docker-compose-local.yml` publishes PostgreSQL, Redis and RustFS on `127.0.0.1`, so the app and worker can run from source against the same stack.
- **Execution.** Saved tests and the playground share the same validation of syntax, size, complexity and runner compatibility. Isolated Playwright runs support Node.js APIs, and k6 supports async and named-scenario scripts. Outcomes come from the Kubernetes exit status, and artifacts are still collected.
- **Playwright.** App, worker and E2E dependencies move to 1.64.0 (Chromium 156, Firefox 157, WebKit 27.2). The editor uses the installed Playwright version for typing, traces and videos are kept on failures and retries, and HTML reports are grouped.
- **AI test dialogs.** Clearer creation guidance, visible API and k6 examples, and improved code-review and analysis layouts. Generated scripts can still be reviewed and edited before they are applied.
- **API.** `GET /api/jobs` returns test scripts only with `?includeScript=true`. `GET /api/context` answers 403, not 401, for a valid token without access. Denials on test execution and job triggers include a machine-readable `code`.
- **Authentication.** Better Auth is upgraded to 1.7.12. Sign-in, sessions, API keys and organizations behave as before.
- **Worker setting.** New `CANCELLED_QUEUED_RECOVERY_ENABLED` (default `false`).

### Fixed

- **Run cancellation.** Cancelling a run that is waiting in the queue ends it right away instead of after about 80 minutes. A repeated cancel is harmless, a run that finishes just as it is cancelled keeps its real result, and workers end a cancelled run that they decline to start.
- **Monitors.** Editing alert channels or regions no longer restarts the check schedule. A database error while scheduling a check retries instead of marking the monitor down. A monitor whose report is stored under a previous storage endpoint can be deleted.
- **Queue reliability.** k6 submissions fail with `queue_unavailable` when no live matching worker exists. Monitor enqueue and publication failures mark the monitor down and advance its failure counters, and missing configured locations count toward All and majority aggregation. Aggregation counters are idempotent, so retries reuse saved final-failure evidence. Bull Board shows retained and disabled queues and the AI SRE triage queue.
- **Status page reliability.** A verified custom domain is never detached or unverified automatically; DNS failures are recorded by the daily check and recover when the records are fixed. Manually resolving an automatic incident stops it from being recreated until the component recovers. Scheduled incident updates require a valid maintenance window in both the dialog and the server action. The notification outbox drains in bounded batches instead of stopping at 100 deliveries per tick, does not re-queue the same rows under a large backlog, and prunes finished delivery rows after 30 days by default (`STATUS_PAGE_DELIVERY_RETENTION_DAYS`; migration `0031_status_page_reliability_hardening.sql`).
- **Status page components.** Changing a component's monitors through the API keeps the weights of monitors that stay linked, unless new `monitorWeights` are sent.
- **Requirements.** Uploading a document stops and reports the problem when a requirement cannot be created, instead of showing success.
- **Usage.** Unsettled Playwright and k6 usage is recovered after a worker restart without being counted twice (migration `0024_execution_usage_receipts.sql`). Database connection limits and k6 duration and virtual-user inputs are validated.
- **AI SRE.** A recurring alert opens a new incident once the previous one is resolved. Failed automatic triage is retried, and concurrent triage returns a conflict instead of an error.
- **Private Agents.** Job results cannot be overwritten by a replay; a matching replay is acknowledged without replacing the saved result. Connector output redaction processes up to 64K characters per text value, and stored excerpts keep their size cap. Expired connector credentials are never sent to agents and report that the connector must be re-authenticated.
- **Version reporting.** The app, worker, Private Agent and support chat report the deployed release, and execution jobs refresh mutable image tags so runs use the intended worker image.

### Security

- Resetting a password also revokes the account's CLI tokens, connected MCP apps and approved sign-in codes, and cancels other pending reset links; job trigger keys are kept. The reset email is sent in the background, so the response does not reveal whether an address has an account, and the reset page requests a fresh CAPTCHA each time.
- The sign-in, sign-up, forgot-password and reset-password forms declare `method="post"`, so an early submit can no longer put credentials in the URL.
- CLI tokens, recorder keys and job trigger keys cannot be created while a super admin is impersonating a user, and Better Auth's own `/api/auth/api-key/*` routes are no longer reachable. The 20-token limit and duplicate-name check are enforced atomically per project, and expired and disabled tokens no longer count toward the limit.
- Job trigger keys stop working while their owner is banned.
- Private Agents refuse plain-HTTP API URLs outside local and private networks (localhost, private and link-local IPs, and `.svc`, `.internal` and `.local` names).
- Slack subscriber URLs are masked in the dashboard.
- The recorder clears a stored key when the instance URL changes instead of reusing it against another host.
- Release validation, release API authentication and dependencies are hardened across the app, worker, docs and recorder.

### Removed

- Slack and Teams inbound incident commands and the collaboration Compose overlay (see the upgrade notes).
- Settings that nothing read, from the Compose files, `.env.example` files and `init-secrets.sh`: `REDIS_URL` (the app and worker use `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD`), `S3_FORCE_PATH_STYLE` (path-style addressing is always on), `AZURE_API_VERSION` (the Azure provider always uses API version `v1`), `MAX_PROJECTS_PER_ORG`, `MONITOR_PRESERVE_STATUS_CHANGES`, `PLAYWRIGHT_HEADLESS` and `K6_MAX_CONCURRENCY`. Values left in an existing `.env` are ignored.

### Recorder

- Connects without setup on every first-party deployment (`app.supercheck.io`, `supercheck.io`, `demo.supercheck.dev`); self-hosted instances keep the explicit URL-setup flow. The options page separates automatic connections from advanced API-key use, reports rate limits, unreachable instances and rejected keys distinctly, and updates live after auto-connect. The Record dialog explains the self-hosted setup with a copyable origin, and an orphaned extension asks for a page refresh instead of showing the install dialog. The recorder docs cover the trust boundary, release flow and troubleshooting.



## [1.3.6] - 2026-09-15

- **AI SRE:** Add incident management, service topology, investigations, Copilot, diagnostic recipes, and Private Agents.
- **API and CLI:** Add incident operations, service topology, Copilot chat, and evidence-brief streaming. Consolidate the CLI and Recorder with the main open-source project.
- **Integrations:** Expand support for Datadog, Sentry, Elasticsearch/OpenSearch, GitLab, PagerDuty, and Opsgenie.
- **Reliability:** Improve Kubernetes test execution and failure reporting, and fix usage synchronization for investigations, connectors, and reports.
- **Security:** Strengthen tenant isolation, permissions, outbound request safety, execution safeguards, and self-hosted secret generation.
- Remove the unsupported Coolify template. Self-hosting remains available through Docker Compose with K3s and gVisor.



## [1.3.5] - 2026-06-17

- **Alert integrations:** Configure custom JSON payloads and HTTP methods for PagerDuty and Opsgenie webhooks.
- **Alert lifecycle:** Add PagerDuty lifecycle actions and deduplication keys to reduce repeated alerts and support automatic resolution.
- **Spending controls:** Add spending limits, notifications, and usage synchronization.
- **Execution visibility:** Show blocked job status and clearer quota and payment errors.
- Fix webhook payload escaping and method handling, and update security dependencies.

## [1.3.4] - 2026-04-13

- **Browser integrations:** Configure self-hosted API access with `CORS_ALLOWED_ORIGINS`, including wildcard subdomains for integrations such as Azure DevOps widgets.
- **Reusable test data:** Store CSV, JSON, YAML, XML, TSV, and plain-text fixtures as file variables for Playwright and k6 tests.
- **Authentication:** Update authentication and API-key support, with the accompanying database migration.
- **Status page domains:** Fix View/Copy links and custom-domain routing, and clarify DNS and TLS setup for self-hosted deployments.
- Fix overflowing organization invitation dialogs and update security dependencies.

**Upgrade note:** Apply the included database migration before starting the upgraded app.

## [1.3.3] - 2026-03-22

- **Sandboxed execution:** Run user-submitted scripts in isolated gVisor execution pods with restricted permissions and network access.
- **Execution locations:** Super Admins can add, edit, and enable or disable locations. Workers discover regional queues dynamically, and projects can restrict available locations.
- **Worker reliability:** Improve queue discovery, heartbeat handling, stale-queue cleanup, and behavior when Redis is unavailable.
- **Email alerts:** Fix delivery to multiple comma-separated recipients and accurately report partial delivery failures.
- Strengthen worker container isolation and patch framework and parser vulnerabilities.

**Upgrade note (self-hosted):** Test execution now uses K3s and gVisor instead of the Docker socket. Run `setup-k3s.sh` on a supported Linux host before upgrading. Workers use a Kubernetes kubeconfig; existing tests and monitors do not need changes. See the [deployment guide](https://supercheck.io/docs/app/deployment/self-hosted).

## [1.3.2] - 2026-03-12

- **Registration controls:** Use `SIGNUP_ENABLED` to control self-hosted signup and `ALLOWED_EMAIL_DOMAINS` to restrict accepted email domains.
- **Organization administration:** Owners and admins can rename organizations. Improve invitations, expired-invite handling, project selection after acceptance, and admin session management.
- **Status page support:** Add email or URL-based `Get in touch` actions to public pages and incident notifications, and fix clearing of support details, headlines, and descriptions.
- **Status page controls:** Remove the per-page branding toggle. Branding is visible by default; use `STATUS_PAGE_HIDE_BRANDING=true` to hide it across the deployment. Add an overview of failed linked monitors.
- **Monitoring:** Allow shorter monitor names and clarify app-side execution capacity versus worker scaling settings.
- **Reports and queues:** Improve Playwright report caching, avoid stale missing-report errors after upload, and fix false capacity errors during Redis failover.
- Harden migration and user-deletion handling, correct regional Redis configuration guidance, and patch dependency vulnerabilities.

## [1.3.1] - 2026-02-25

- **Public status pages:** Add localization in more than 20 languages, embeddable SVG status badges, and incident calendar feeds for Google Calendar, Apple Calendar, and Outlook.
- Improve incident details, subscription management, and mobile status page layouts.
- Improve email signup and invitations, add basic-auth support for the sign-in page, and support SMTP services that do not require credentials.
- Clarify custom-domain DNS setup and Cloudflare proxy requirements, and fix custom-domain removal.
- Update Playwright and patch XML parsing, badge generation, and pattern-matching vulnerabilities.

## [1.3.0] - 2026-02-16

- **Supercheck CLI:** Introduce testing, monitoring, and reliability as code through `@supercheck/cli`.
- **AI analysis:** Add monitor health assessments and Playwright/k6 job-run failure diagnosis and execution insights.
- Add TypeScript support for Playwright and k6 scripts.
- Improve invitations and project assignments, including visibility of pending and expired invitations.
- Improve documentation search and command guidance, strengthen AI endpoint permissions, and redact secrets from execution output.

## [1.2.3] - 2026-01-22

- **Edge Recorder:** Add the Supercheck Recorder extension for Microsoft Edge.
- **Monitoring:** Add checks for services that should be down and custom headers for HTTP monitors.
- Support variables and secrets in synthetic monitor scripts.
- Add the Coolify deployment template, later removed in 1.3.6.
- Improve cached-data freshness and fix requirement updates, audit-log layouts, monitor creation controls, and Microsoft Teams webhook validation.

## [1.2.2] - 2026-01-17

- **Supercheck Recorder:** Record browser interactions as Playwright tests and connect the extension directly from Playground.
- **Requirements:** Add AI-powered extraction from uploaded documents and fix PDF/DOCX extraction and upload-size handling.
- **Notifications:** Add Microsoft Teams integration through Power Automate webhooks.
- **AI providers:** Add Azure OpenAI, Anthropic, Google Gemini, Vertex AI, AWS Bedrock, and OpenRouter support, plus an AI error helper.
- Add Super Admin CSV user export and configurable CNAME targets for self-hosted status page domains.
- Fix cached-navigation loading behavior, improve webhook validation and self-hosting compatibility, and update security dependencies.

## [1.2.1] - 2025-12-17

- **Regional execution:** Add location-aware workers and live worker health checks.
- **Faster navigation:** Improve dashboard, editor, and status page loading through caching, prefetching, and more efficient data fetching.
- Improve scheduler initialization and retry handling, and support partial job updates.
- Improve execution-time reporting and monitor and system-health counts; exclude execution errors from failed-run analytics.
- Fix authentication hydration, background-update memory leaks, and job-status cache handling.

## [1.2.0] - 2025-11-16

- **AI testing:** Generate Browser, API, and Performance tests; stream k6 fixes; and analyze k6 runs with comparisons.
- **Performance testing:** Add k6 execution, dashboards, run comparisons, and virtual-user minute usage metrics.
- **Public status pages:** Add custom domains, incident subscriptions through RSS and Slack, and public service-health displays.
- **Teams and self-hosting:** Add self-hosted deployment mode, organization permissions, and role-based run cancellation.
- **Account security:** Add session invalidation, login lockouts, email verification, API-key hashing, and CAPTCHA protection for cloud organization creation.
- **Live execution:** Add streamed progress, queue health monitoring, atomic capacity enforcement, and clearer execution-time and usage reporting.
- **Usage and monitoring:** Add AI credit tracking, billing UI, and 24-hour and 30-day monitor statistics.
- Improve stream reconnection and container builds, and strengthen request validation, outbound request protection, rate limits, and audit logging.

## [1.1.0] - 2025-09-22

- Add HTTP, host reachability, and port monitoring with configurable notification providers.
- Add scheduled jobs, test variables, and Docker Compose production deployment.
- Add configurable AI models and improve deployment configuration.

## [1.0.0] - 2025-08-29

- Initial release with Playwright browser testing and API testing.
- Add test execution, reports, and results visualization.
- Add project and team management, authentication, and authorization.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/v1.7.0...HEAD
[1.7.0]: https://github.com/supercheck-io/supercheck/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/supercheck-io/supercheck/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/supercheck-io/supercheck/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/supercheck-io/supercheck/compare/v1.3.6...v1.4.0
[1.3.6]: https://github.com/supercheck-io/supercheck/compare/v1.3.5...v1.3.6
[1.3.5]: https://github.com/supercheck-io/supercheck/compare/v1.3.4...v1.3.5
[1.3.4]: https://github.com/supercheck-io/supercheck/compare/v1.3.3...v1.3.4
[1.3.3]: https://github.com/supercheck-io/supercheck/compare/v1.3.2...v1.3.3
[1.3.2]: https://github.com/supercheck-io/supercheck/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/supercheck-io/supercheck/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/supercheck-io/supercheck/compare/v1.2.3...v1.3.0
[1.2.3]: https://github.com/supercheck-io/supercheck/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/supercheck-io/supercheck/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/supercheck-io/supercheck/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/supercheck-io/supercheck/releases/tag/v1.2.0
