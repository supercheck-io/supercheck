# Changelog

Notable changes to the Supercheck app and worker, including upgrade requirements for self-hosted installations. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The CLI is versioned separately; see [cli/CHANGELOG.md](cli/CHANGELOG.md). Prerelease builds (`-canary.N`) are not listed.

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

## [1.8.0] - 2026-12-07

This release adds two-factor authentication and deploy tracking, and makes runs, monitors and data retention more reliable.

### Upgrade notes

- **Migrations.** The app applies four migrations on start. One builds an index without locking its table, so the first start after the upgrade can take a little longer on a large database.
- **Remote workers.** Upgrade the main server first, then every remote worker. Workers now check a monitor against its current saved target, not the one queued with the check.
- **CLI.** `supercheck deployments` needs CLI 0.8.0 or later.

### Added

- **Two-factor authentication.** Users on every plan can require a code from an authenticator app, with 10 single-use backup codes, after password, GitHub or Google sign-in. Turn it on under **Account → Security**. Changes are audited and emailed, and super admins can reset it for a verified user who lost their device. Self-hosted: keep `BETTER_AUTH_SECRET` stable, since it encrypts the 2FA secrets.
- **Deploy tracking.** Record deploys from CI with `supercheck deployments record` or `POST /api/sre/deployments`. Service pages show recent deploys with version, status and environment; AI SRE briefs and investigations cite deploys of the incident's services from the day before it started; the MCP server adds `list_deployments`. Deploys are kept for 13 months.

### Fixed

- **Run failure reasons.** Failed runs show a readable reason, and a finished run no longer reports a false report timeout.
- **Heartbeat state.** A heartbeat monitor shows up or down as soon as its first ping arrives, instead of waiting for the next check.
- **Monitor checks.** A check uses the monitor's current target, and monitors created through the API or CLI without alert settings get the default incident settings, so failures open incidents. Alerts stay off until you turn them on and add channels.
- **Connector errors.** A failed connector check shows a short TLS message instead of raw OpenSSL text.
- **Requirement coverage.** Coverage refreshes after a k6 job runs.
- **Execution and scheduling.** Run pods are no longer evicted mid-run by the cluster autoscaler, runs get more time to start, monitors with the same interval no longer all fire on the same second, and duplicate schedules are removed.
- **Self-hosted first run.** The first run on a Docker install without k3s no longer fails.
- **Super Admin.** The users list shows every user, not only the newest 200.
- **Data retention.** Cleanup shares its work fairly across organizations, and purging expired status page subscribers no longer scans the whole table.
- **Status page notifications.** Subscriber notifications retry for about 30 minutes instead of about a minute, so a short outage of the receiving endpoint no longer drops them.
- **Supercheck Cloud.** Plan limits, usage reporting and account recovery are more reliable.
- **Logs and errors.** Signed-out dashboard loads are no longer logged as failures, and server errors carry the running version.

### Security

- **Docs dependencies.** DOMPurify in the docs site is updated to 3.5.1.

## [1.7.0] - 2026-12-05

This release adds heartbeat, MCP and AI endpoint monitors, agent tests, maintenance windows and incident handling.

### Upgrade notes

- **Execution sandbox check.** Re-run `setup-k3s.sh --execution-plane-only` on k3s installs, or test runs fail with an execution isolation error.
- **Upgrading from before 1.6.0.** Follow the [1.6.0 upgrade guide](https://github.com/supercheck-io/supercheck/blob/v1.6.0/docs/content/docs/app/deployment/self-hosted.mdx#upgrade) first, including the MinIO migration for releases before 1.4.0.
- **Retention is always on.** The `*_CLEANUP_*`, `*_AGGREGATION_*`, `*_RETENTION_DAYS`, `PLAYGROUND_CLEANUP_*`, `DELETION_SWEEP_*` and `TELEMETRY_RETENTION_*` settings are ignored, except `MISSING_CYCLE_RETENTION_DAYS`, which the worker still reads. A cleanup you switched off now runs, and the first run deletes raw results, job runs, alert history and telemetry older than the fixed windows. Back up first if you need that history.
- **Upgrade order.** Upgrade the main server first (it applies the migrations the new worker needs), then every remote worker straight after. Until a worker is upgraded it reports AI endpoint monitors and monitors with a project-secret credential as down, so create those only after. Trial, deletion and credential jobs move to a new `data-lifecycle-urgent` queue, and the legacy `k6-job-scheduler` queue is gone. With more than one app replica, stop every old replica before starting the new version, or a k6 schedule edited by an old replica stops running.
- **Email changes.** Mail comes from `Supercheck <SMTP_FROM_EMAIL>` unless `SMTP_FROM_NAME` is set or the address already has a display name, and sign-up, reset and invitation subjects start with `[Supercheck]`; update mail filters.
- **Webhook retries.** Webhook channels retry failed deliveries, so custom receivers must ignore duplicates.
- **Deprecated settings.** `NEXT_PUBLIC_BASE_URL`, `NEXTAUTH_SECRET`, `AUTH_SECRET`, `PRIVATE_AGENT_POLL_INTERVAL_MS` and `STATUS_PAGE_CNAME_TARGET` still work with a warning.

### Added

- **Heartbeat monitors.** Monitor cron jobs and backups with a ping URL; a missed or failed ping opens an alert and incident.
- **MCP monitors.** Check a remote MCP server's login, required tools and an optional call, and warn when its tools change.
- **AI endpoint preset.** Check an OpenAI-compatible chat API with one streamed call, including key, credit, rate-limit and stream failures.
- **Agent tests.** Run your own AI agent through repeated prompts and assert on pass rate, tools, latency and tokens.
- **Maintenance windows.** Schedule one-off or recurring maintenance that mutes alerts, incidents and uptime while monitors keep running.
- **Incident handling.** Declare incidents, add notes, change status and save post-mortems from the app, API, CLI and MCP.
- **Reminders and escalation.** The default policy reminds about unacknowledged incidents and can escalate once to a channel or member.
- **Paging channels.** PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io are available as channels with test pages.
- **Service map and job pages.** A map of service dependencies and a dedicated page for each job with schedule, results and history.
- **Project setup.** A guided first run adds monitors, alert channels and a status page, with a getting-started checklist.
- **Monitor credentials and SSL.** HTTP monitor credentials can come from a project secret, and the SSL check is offered when creating a website monitor.
- **Deletion and restore.** Deleting jobs, monitors and organizations runs safely in the background, and deleted projects can be restored.
- **Secret key rotation.** After the app and every worker run 1.7.0, roll out `OLD_KEY,NEW_KEY` everywhere, then `NEW_KEY,OLD_KEY`; existing secrets stay readable through the old key. Keep the old key until every encrypted item is re-saved (see [Changing the encryption key](https://supercheck.io/docs/app/automate/variables#encryption-key)).
- **Flaky rate.** The Tests list shows how often each test passed only after a retry in the last 30 days.

### Changed

- **Sidebar and navigation.** Three groups, one Create menu and live counts of monitors down, open incidents and running jobs.
- **MCP permissions.** The consent screen shows Read, Manage incidents and AI SRE, and a new connection gets only the permissions you tick.
- **Incident page.** Overview, Investigation and Post-mortem tabs replace side sheets, with a short AI summary on the overview.
- **Status pages.** Subscriber notifications are opt-in, and the preview opens full screen.
- **Log evidence.** Repeated log lines are grouped, errors come first, and **Max rows** applies after grouping.
- **Side sheets.** Long forms and details open in a right-hand panel that fills the screen on a phone.
- **Project scoping and names.** Monitors and runs answer only within their project, and test and job names must be unique.

### Fixed

- **Maintenance.** Finished windows delete cleanly, edits notify subscribers only when asked, and badges appear without a reload.
- **Run reliability.** Jobs stop showing Running after a run ends, and queued runs resume after a Redis failover.
- **Incident ownership.** Removing someone from a project or organization clears them as incident assignee and commander.
- **Self-hosted capacity.** With no capacity settings, a self-hosted install allows one running and ten queued runs.

### Removed

- **Retired features.** The Opsgenie channel and connector, and the unused SRE chat attachment option, are removed.

### Security

- **Secret and impersonation safety.** Secrets are redacted from agent results, and impersonating super admins cannot reveal secrets or delete projects.
- **Execution isolation.** Test runs cannot reach Azure or Oracle cloud metadata, and the k6 report is served apart from the app origin.

## [1.6.0] - 2026-11-05

This release adds incident watchers and policy, incident Copilot, automatic investigations and MCP incident actions.

### Upgrade notes

- **Report origin.** `REPORTS_ORIGIN` is removed; remove the setting and any DNS, TLS or proxy routing for that host.
- **Private monitor targets.** Creating or retargeting a monitor rejects private addresses; set `ALLOW_INTERNAL_TARGETS=true` on the app and worker to allow them.
- **Old unsubscribe links.** Links in emails sent before this release stop working; new emails carry signed links.

### Added

- **Incident watchers and policy.** Watch incidents for email updates, and each project has default channels, owner email and optional reminders.
- **Incident Copilot.** A side drawer drafts customer-facing status updates and resolution notes for review.
- **Automatic investigations.** Off by default, severe incidents get a full investigation and lower severities a triage.
- **MCP incident actions.** Tools assign, acknowledge, resolve, triage, investigate and brief incidents, checked against the caller's role.
- **Organization and telemetry.** Owners can delete their organization, and operational telemetry is purged on a schedule.

### Fixed

- **Run integrity.** Monitor alerts retry instead of being lost, and a Playwright run is not repeated when saving its result fails.
- **Status page emails.** Incident emails send when no encryption key is configured.

### Security

- **Subscriber security.** Status page verification tokens are hashed, webhook secrets encrypted and unsubscribe links signed.

## [1.5.0] - 2026-10-30

This release adds incident ownership and structured investigations, more AI SRE connectors, account settings and simpler self-hosted upgrades.

### Upgrade notes

- **Required secrets.** Compose no longer falls back to built-in database, Redis or auth secrets; restore your installed environment file, and never generate new values.
- **Database TLS.** `sslmode` in the connection string is honoured; an external database with a private certificate authority needs that CA trusted in the containers.
- **Removed connectors.** Existing AI SRE connectors of removed types are deleted with their credentials; Slack, Teams and webhook notifications are unaffected.

### Added

- **Alerts and incidents.** A failing monitor or job opens one incident, later failures join it, and recovery resolves it.
- **Incident ownership.** Incidents have an assignee, commander and acknowledgement, and resolving requires a summary.
- **Structured investigations.** Investigations return a conclusion, ranked hypotheses with evidence and next checks, with similar incidents.
- **More AI SRE connectors.** Jaeger, New Relic, Splunk, Google Cloud and Azure Monitor provide live evidence, directly or through a Private Agent.
- **Account dialog.** Edit your name, photo and preset avatar, see connected apps and leave the organization.
- **Cookieless reports.** Reports can be served from a separate origin through signed, short-lived links.
- **Self-hosted upgrade and backup.** `install.sh --upgrade` upgrades in one step, and `backup.sh` backs up and restores data, files and configuration.
- **Delivery history.** A Notifications tab lists sent messages, and a failure without an incident can open one.

### Changed

- **Email and chat formatting.** Emails share one layout, and Slack, Teams, Discord and Telegram messages use each platform's formatting.
- **People display.** A shared avatar and name cell appears across tables and incident pages.
- **Copilot during the trial.** Chat, evidence brief and post-mortem routes are unavailable during the trial.
- **Monitor frequency.** Synthetic monitors cannot run more often than every five minutes through the API and CLI.

### Fixed

- **Monitors.** Skipped checks are no longer recorded as down, and editing keeps hidden settings and custom intervals.
- **Runs and jobs.** Blocked and cancelled runs are reported correctly, and the runs page shows truncated lists.
- **Status pages.** Public pages fail loudly when data cannot load and no longer widen scoped subscribers.

### Removed

- **Investigation Map and Signals.** The Investigation Map and the Signals view are removed.

### Security

- **Secrets and account safety.** Secrets are scrubbed from reports, variable changes are audited, and suspended users cannot mint credentials.

## [1.4.0] - 2026-10-26

This release replaces MinIO with RustFS, adds a read-only MCP server, and opens requirements and status pages to the API and CLI.

### Upgrade notes

- **Storage migration.** Run the provided MinIO-to-RustFS migration script before upgrading and set the storage access keys; the RustFS admin console is gone.
- **Slack and Teams commands.** Inbound incident commands and the collaboration Compose overlay are removed; remove the overlay from your Compose command.
- **Automatic triage.** Automatic AI SRE triage is opt-in; set `SRE_AUTOMATION_ENABLED=true` on the app and worker to keep it.
- **Playwright 1.64.** Elements in hidden iframes count as hidden, `ariaRef()` is replaced by `ariaSnapshot()`, and video options move to `recordVideo`; update saved tests that use them.

### Added

- **MCP server.** A read-only MCP server lets AI tools read one project, with OAuth sign-in, redacted credentials and role checks on every call.
- **Requirements, status pages and tags over the API.** Create and manage requirements, pages and monitor tags from scripts and the CLI.
- **Browser sign-in for the CLI.** Approve a short code in the browser instead of copying a token.
- **One-command install.** A script takes a fresh Ubuntu or Debian server to a verified install with preflight checks and a health check.
- **Status pages.** Scheduled maintenance, automatic outage and recovery incidents, webhook secret rotation and recorded delivery attempts.
- **Playwright templates.** Four optional templates cover diagnostics, passkeys, WebMCP and job-scoped test locks.
- **AI providers.** DeepSeek V4.1 Flash is available as an optional provider.
- **Cloud trial.** New Cloud organizations start with a free trial.

### Changed

- **Status page health.** Component health follows linked monitors, and incident updates notify subscribers with their own content.
- **Copilot.** General and incident chat share one screen, and a new chat keeps its incident context.
- **Self-hosted Compose.** One Compose file with optional HTTPS and Private Agent profiles, plus a local file for running from source.
- **Execution.** Isolated Playwright runs support Node.js APIs, and k6 supports async and named-scenario scripts.

### Fixed

- **Run cancellation and monitors.** Cancelling a queued run ends it immediately, and monitor schedule edits no longer restart checks.
- **Status page reliability.** Verified custom domains stay attached, and resolved automatic incidents are not recreated.

### Removed

- **Slack and Teams commands and unused settings.** Inbound commands, the collaboration overlay and several unread settings are removed.

### Security

- **Password and key safety.** Password reset revokes CLI tokens and connected apps, and keys cannot be created while impersonating a user.

## [1.3.6] - 2026-09-15

### Added

- **AI SRE.** Incident management, service topology, investigations, Copilot, diagnostic recipes and Private Agents.
- **API and CLI.** Incident operations, service topology, Copilot chat and evidence-brief streaming.
- **Integrations.** Datadog, Elasticsearch/OpenSearch, GitLab, PagerDuty and Opsgenie.

### Fixed

- **Reliability.** Kubernetes test execution, failure reporting and usage sync are improved.

### Removed

- **Coolify template.** The unsupported template is removed.

### Security

- **Hardening.** Tenant isolation, permissions, outbound request safety and execution safeguards are strengthened.

## [1.3.5] - 2026-06-17

### Added

- **Alert integrations.** Custom JSON payloads and HTTP methods for PagerDuty and Opsgenie webhooks.
- **Alert lifecycle.** PagerDuty lifecycle actions and deduplication keys reduce repeated alerts and support automatic resolution.
- **Spending and visibility.** Spending limits, notifications, blocked job status and clearer quota errors.

### Fixed

- **Webhooks.** Webhook payload escaping and method handling are fixed.

### Security

- **Dependencies.** Security dependencies are updated.

## [1.3.4] - 2026-04-13

### Upgrade notes

- **Migration.** Apply the included database migration before starting the upgraded app.

### Added

- **Browser integrations.** Self-hosted API access through configurable cross-origin rules, including wildcard subdomains.
- **File variables.** Store CSV, JSON, YAML, XML, TSV and plain-text fixtures as file variables for Playwright and k6 tests.
- **Authentication.** Authentication and API-key support are updated.

### Fixed

- **Status page domains.** View and copy links and custom-domain routing work, and DNS and TLS setup is clearer.
- **Dialogs.** Organization invitation dialogs no longer overflow.

### Security

- **Dependencies.** Security dependencies are updated.

## [1.3.3] - 2026-03-22

### Upgrade notes

- **K3s and gVisor.** Test execution uses K3s and gVisor instead of the Docker socket; run `setup-k3s.sh` on a supported Linux host before upgrading.

### Added

- **Sandboxed execution.** Run user scripts in isolated gVisor pods with restricted permissions and network access.
- **Execution locations.** Super admins can manage locations, workers discover regional queues, and projects can restrict locations.

### Changed

- **Worker reliability.** Queue discovery, heartbeat handling and stale-queue cleanup are improved.

### Fixed

- **Email alerts.** Delivery to multiple recipients and partial-failure reporting are fixed.

### Security

- **Isolation.** Worker container isolation is stronger, and framework and parser vulnerabilities are patched.

## [1.3.2] - 2026-03-12

### Added

- **Registration controls.** Self-hosted signup and accepted email domains can be restricted.
- **Organization administration.** Owners and admins can rename organizations, and invitations and admin sessions are improved.
- **Status pages.** Email or URL contact actions, clearer branding controls and an overview of failed linked monitors.
- **Monitoring.** Shorter monitor names are allowed, and the difference between app capacity and worker scaling is clearer.

### Fixed

- **Status pages and reports.** Clearing support details works, and Playwright report caching and capacity errors during Redis failover are fixed.

### Security

- **Dependencies.** Dependency vulnerabilities are patched.

## [1.3.1] - 2026-02-25

### Added

- **Public status pages.** Localization in more than 20 languages, embeddable SVG badges and calendar feeds.
- **Sign-in.** Basic-auth support for the sign-in page and SMTP services that need no credentials.

### Changed

- **Incident and status pages.** Incident details, subscription management and mobile layouts are improved.
- **Custom domains.** DNS setup and Cloudflare proxy requirements are clearer.

### Fixed

- **Custom domains.** Removing a custom domain works.

### Security

- **Dependencies.** Playwright is updated, and XML parsing, badge generation and pattern-matching vulnerabilities are patched.

## [1.3.0] - 2026-02-16

### Added

- **Supercheck CLI.** Testing, monitoring and reliability as code through `@supercheck/cli`.
- **AI analysis.** Monitor health assessments and diagnosis and insights for Playwright and k6 job runs.
- **TypeScript.** TypeScript support for Playwright and k6 scripts.

### Changed

- **Invitations and security.** Invitations and project assignments are improved, and secrets are redacted from execution output.

## [1.2.3] - 2026-01-22

### Added

- **Edge Recorder.** The Supercheck Recorder extension for Microsoft Edge.
- **Monitoring.** Checks for services that should be down and custom headers for HTTP monitors.
- **Variables.** Variables and secrets in synthetic monitor scripts.

### Fixed

- **Caching and UI.** Cached-data freshness, requirement updates, audit-log layouts and Teams webhook validation.

## [1.2.2] - 2026-01-17

### Added

- **Supercheck Recorder.** Record browser interactions as Playwright tests and connect the extension from the Playground.
- **Requirements.** AI-powered extraction from uploaded documents.
- **Notifications.** Microsoft Teams through Power Automate webhooks.
- **AI providers.** Azure OpenAI, Anthropic, Google Gemini, Vertex AI, AWS Bedrock and OpenRouter.
- **Admin tools.** CSV user export and configurable CNAME targets for self-hosted status page domains.

### Fixed

- **Navigation and webhooks.** Cached-navigation loading and webhook validation are improved.

### Security

- **Dependencies.** Security dependencies are updated.

## [1.2.1] - 2025-12-17

### Added

- **Regional execution.** Location-aware workers and live worker health checks.
- **Faster navigation.** Dashboard, editor and status page loading is improved with caching and prefetching.

### Changed

- **Scheduling.** Scheduler initialization and retry handling are improved, and partial job updates are supported.
- **Reporting.** Execution-time reporting and monitor and system-health counts are improved.

### Fixed

- **Authentication and caching.** Authentication hydration, background memory leaks and job-status caching are fixed.

## [1.2.0] - 2025-11-16

### Added

- **AI testing.** Generate browser, API and performance tests, stream k6 fixes and analyze k6 runs with comparisons.
- **Performance testing.** k6 execution, dashboards, run comparisons and virtual-user minute usage.
- **Public status pages.** Custom domains, RSS and Slack incident subscriptions and public service-health displays.
- **Self-hosting and roles.** Self-hosted deployment mode, organization permissions and role-based run cancellation.
- **Account security.** Session invalidation, login lockouts, email verification, API-key hashing and CAPTCHA.
- **Live execution.** Streamed progress, queue health monitoring, atomic capacity enforcement and clearer usage reporting.
- **Usage and monitoring.** AI credit tracking, billing interface and 24-hour and 30-day monitor statistics.

### Fixed

- **Reliability and security.** Stream reconnection, request validation, outbound request protection, rate limits and audit logging are strengthened.

## [1.1.0] - 2025-09-22

### Added

- **Monitoring.** HTTP, host reachability and port monitoring with configurable notification providers.
- **Jobs and variables.** Scheduled jobs and test variables.
- **Deployment and AI.** Docker Compose production deployment, configurable AI models and improved deployment configuration.

## [1.0.0] - 2025-08-29

### Added

- **Browser and API testing.** Playwright browser tests and API testing.
- **Runs and reports.** Test execution, reports and results visualization.
- **Teams.** Project and team management, authentication and authorization.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/v1.8.0...HEAD
[1.8.0]: https://github.com/supercheck-io/supercheck/compare/v1.7.0...v1.8.0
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
