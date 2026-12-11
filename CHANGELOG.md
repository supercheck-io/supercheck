# Changelog

Notable changes to Supercheck. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The CLI is versioned separately; see [cli/CHANGELOG.md](cli/CHANGELOG.md). Prerelease builds (`-canary.N`) are not listed.

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

## [1.8.0] - 2026-12-11

This release adds two-factor authentication, deploy tracking, status page incident automation and a Help menu, and makes runs, monitors, incidents and billing more reliable.

### Added

- **Two-factor authentication.** Protect your account with an authenticator app and backup codes. Turn it on under **Account → Security**.
- **Deploy tracking.** Record deploys from CI, the API or `supercheck deployments` (CLI 0.8.0). Service pages list recent deploys, and AI SRE investigations take them into account.
- **HTTPS for custom status page domains.** Status pages on your own domain get a certificate automatically. Point the domain's CNAME at the address shown in the status page settings, then select **Verify DNS**.
- **Status page incidents from CI.** Post, update and resolve public status page incidents from the API or `supercheck status-incident` (CLI 0.8.0), and record a past outage with its start and end times. Automatic incidents take an impact level and a subscriber-notification choice per component.
- **Help menu.** The sidebar's Help menu links to the docs and the changelog and shows the app version.
- **Setup guide.** Project setup moves from the dashboard card to a **Setup guide** button in the top bar, which shows your progress and opens the checklist in a side panel.

### Fixed

- **Run status.** Cancelled runs show as cancelled, and failed runs show a readable reason instead of a false report timeout.
- **Heartbeat state.** A heartbeat monitor shows up or down as soon as a ping arrives, including a `/fail` ping, instead of waiting for the next check.
- **Monitor checks.** A check always uses the monitor's current target, a slow AI endpoint or website check is no longer marked missing in a region, and monitors created through the API or CLI get the default incident settings.
- **Monitor input.** Monitor names, request headers and URLs with embedded credentials are checked when you save, not when the check runs.
- **Incidents and maintenance.** Incident numbers, maintenance targets and removed monitors are handled consistently in the app, API and MCP, and past maintenance windows list in the order they ended.
- **API requests.** A request body must be a JSON object, an oversized body answers `413` with the limit, and any well-formed ID that does not exist answers `404`.
- **Status page notifications.** Subscriber notifications retry for about 30 minutes, so a short outage of the receiving endpoint no longer drops them.
- **Connector errors.** A failed connector check shows a short TLS message instead of raw OpenSSL text.
- **Requirement coverage.** Coverage refreshes after a k6 job runs.
- **Alert history.** Alerts from a deleted monitor or job stay in the alert history.
- **Run details.** Run details link to the console log, and the failure reason names the first failing test.
- **Check timeouts.** Monitor check timeouts are capped at 300 seconds.
- **Supercheck Cloud.** Plan limits, usage reporting, seat changes and account recovery are more reliable.
- **Monitor response time.** For a monitor checked from several locations, **Current** now shows the average of the latest check in each location, and a tooltip lists them.
- **Monitor page.** The monitor detail page no longer shifts while its data loads, and the filters and alert form are tidier.
- **Microsoft Teams.** A Teams channel whose webhook URL no longer exists now fails **Test connection** and alert delivery with a clear message instead of reporting success.
- **k6 runs.** Very short k6 runs now have a report and console log, a k6 script that never ends is stopped at its planned duration, and the Playground runs k6 directly when only one location can run it.
- **Secrets in logs.** A script that prints its environment no longer writes encoded secrets to the run log.
- **Super Admin.** On Supercheck Cloud, Super Admin access requires two-factor authentication, and a super admin can no longer impersonate another super admin.
- **Audit and limits.** Notification channel changes and test runs started through the API or CLI are in the audit log, draft status pages no longer count toward the status page limit, and usage no longer counts deleted projects.
- **Database connections.** Pages that refresh often, such as an open monitor, respond faster.
- **MCP tools.** Every MCP tool now describes its result shape, so clients can read it.
- **CLI logout.** `supercheck logout` now revokes only the token it signed in with. Job trigger keys and tokens created with it keep working, so CI pipelines are not broken, and logout says how many it left active. Revoking or disabling a token from the dashboard still revokes everything created with it. Once a token has logged out it cannot be revoked from the dashboard, so revoke the keys it left active one by one, or revoke the token that created it.

## [1.7.0] - 2026-12-05

This release adds heartbeat, MCP and AI endpoint monitors, agent tests, maintenance windows and incident handling.

### Added

- **Heartbeat monitors.** Monitor cron jobs and backups with a ping URL; a missed or failed ping raises an alert.
- **MCP monitors.** Check a remote MCP server's sign-in and tools, and get warned when its tools change.
- **AI endpoint monitoring.** Check an OpenAI-compatible API, including key, credit, rate-limit and streaming failures.
- **Agent tests.** Run your AI agent through repeated prompts and assert on pass rate, tool use, latency and tokens.
- **Maintenance windows.** Schedule one-off or recurring maintenance that pauses alerts and keeps uptime accurate.
- **Incident handling.** Declare incidents, add notes, update status and write post-mortems from the app, API, CLI and MCP.
- **Reminders and escalation.** Get reminded about unacknowledged incidents and escalate to a channel or teammate.
- **Paging channels.** PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io.
- **Service map and job pages.** See service dependencies, and each job's schedule, results and history on one page.
- **Guided project setup.** Add your first monitors, alert channels and status page from a getting-started checklist.
- **Restore deleted projects.** Deleted projects can be restored.
- **Flaky test rate.** See how often each test passed only after a retry.

### Changed

- **Navigation.** A simpler sidebar with one Create menu and live counts of monitors down, open incidents and running jobs.
- **Incident page.** Overview, Investigation and Post-mortem tabs, with a short AI summary.
- **MCP permissions.** New connections get only the permissions you choose.
- **Status page subscribers.** Subscriber notifications are opt-in.
- **Webhook retries.** Failed webhook deliveries are retried, so receivers should ignore duplicates.

### Removed

- **Opsgenie.** The Opsgenie channel and connector are removed.

### Security

- **Secret protection.** Secrets are redacted from AI agent results.

## [1.6.0] - 2026-11-05

This release adds incident watchers, incident Copilot and automatic investigations.

### Added

- **Incident watchers.** Follow an incident to get email updates.
- **Incident defaults.** Set default channels and reminders for each project.
- **Incident Copilot.** Draft customer-facing status updates and resolution notes.
- **Automatic investigations.** Optionally investigate severe incidents automatically.
- **MCP incident actions.** Acknowledge, assign, resolve and investigate incidents from AI tools.
- **Organization deletion.** Owners can delete their organization.

### Fixed

- **Alert delivery.** Monitor alerts are retried instead of being lost.

### Security

- **Status page subscribers.** Unsubscribe links are signed; links in emails sent before 1.6.0 no longer work.
- **Private monitor targets.** Monitors cannot target private network addresses.

## [1.5.0] - 2026-10-30

This release adds incident ownership, structured investigations and more AI SRE connectors.

### Added

- **Alerts open incidents.** A failing monitor or job opens one incident, and recovery resolves it.
- **Incident ownership.** Assign an owner and commander, and acknowledge incidents.
- **Structured investigations.** A conclusion, ranked hypotheses with evidence, and similar past incidents.
- **More AI SRE connectors.** Jaeger, New Relic, Splunk, Google Cloud and Azure Monitor.
- **Account settings.** Edit your name and photo, and see connected apps.
- **Delivery history.** See every notification that was sent.

### Changed

- **Notification formatting.** Emails share one layout, and Slack, Teams, Discord and Telegram messages use each platform's formatting.
- **Monitor frequency.** Synthetic monitors run at most every five minutes.

### Fixed

- **Monitor accuracy.** Skipped checks are no longer recorded as down.

### Removed

- **Investigation Map and Signals.** Both views are removed.

## [1.4.0] - 2026-10-26

This release adds an MCP server and brings requirements and status pages to the API and CLI.

### Added

- **MCP server.** Let AI tools read your project with OAuth sign-in and role checks.
- **More of Supercheck over the API.** Manage requirements, status pages and monitor tags from scripts and the CLI.
- **Browser sign-in for the CLI.** Approve a short code in the browser instead of copying a token.
- **Status page maintenance.** Scheduled maintenance, and automatic outage and recovery incidents.
- **Cloud trial.** New Cloud organizations start with a free trial.

### Changed

- **Playwright 1.64.** Elements in hidden iframes count as hidden, `ariaRef()` is replaced by `ariaSnapshot()`, and video options move to `recordVideo`.
- **Automatic triage.** Automatic AI SRE triage is opt-in.
- **Status page health.** Component health follows linked monitors.

### Removed

- **Slack and Teams commands.** Inbound incident commands from Slack and Teams are removed.

## [1.3.6] - 2026-09-15

### Added

- **AI SRE.** Incident management, service topology, investigations, Copilot and Private Agents.
- **Integrations.** Datadog, Elasticsearch, OpenSearch, GitLab and PagerDuty.

## [1.3.5] - 2026-06-17

### Added

- **Alert integrations.** Custom JSON payloads for webhooks, and PagerDuty deduplication and automatic resolution.
- **Spending limits.** Set spending limits and get notified before you reach them.

## [1.3.4] - 2026-04-13

### Added

- **File variables.** Use CSV, JSON, YAML, XML and text fixtures in Playwright and k6 tests.

### Fixed

- **Status page domains.** Custom domains route reliably, and setup is clearer.

## [1.3.3] - 2026-03-22

### Added

- **Sandboxed execution.** Tests run in isolated sandboxes with restricted network access.
- **Execution locations.** Choose which locations run each project's checks.

## [1.3.2] - 2026-03-12

### Added

- **Organization settings.** Rename organizations and manage invitations.
- **Status page contacts.** Add an email or URL contact, and see failed linked monitors at a glance.

## [1.3.1] - 2026-02-25

### Added

- **Status pages.** More than 20 languages, embeddable badges and calendar feeds.

## [1.3.0] - 2026-02-16

### Added

- **Supercheck CLI.** Testing, monitoring and reliability as code with `@supercheck/cli`.
- **AI analysis.** Health assessments for monitors and diagnosis for Playwright and k6 runs.
- **TypeScript.** TypeScript support for Playwright and k6 scripts.

## [1.2.3] - 2026-01-22

### Added

- **Supercheck Recorder for Edge.** The recorder extension is available for Microsoft Edge.
- **Monitoring.** Custom headers for HTTP monitors, and checks for services that should be down.
- **Variables in monitors.** Use variables and secrets in synthetic monitor scripts.

## [1.2.2] - 2026-01-17

### Added

- **Supercheck Recorder.** Record browser interactions as Playwright tests.
- **Requirements from documents.** Extract requirements from uploaded documents with AI.
- **Microsoft Teams.** Send notifications to Teams.

## [1.2.1] - 2025-12-17

### Added

- **Regional execution.** Run checks from multiple regions.
- **Faster navigation.** Dashboards, editors and status pages load faster.

## [1.2.0] - 2025-11-16

### Added

- **AI test generation.** Generate browser, API and performance tests.
- **Performance testing.** k6 load tests with dashboards and run comparisons.
- **Public status pages.** Custom domains, and RSS and Slack subscriptions.
- **Roles.** Organization roles and permissions.
- **Account security.** Email verification, login lockouts and hashed API keys.

## [1.1.0] - 2025-09-22

### Added

- **Monitoring.** HTTP, ping and port monitors with notifications.
- **Jobs and variables.** Scheduled jobs and test variables.

## [1.0.0] - 2025-08-29

### Added

- **Browser and API testing.** Playwright browser tests and API tests.
- **Runs and reports.** Test runs with reports and results.
- **Teams.** Projects, members and sign-in.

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
