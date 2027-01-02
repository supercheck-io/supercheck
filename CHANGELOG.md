# Changelog

Notable changes to Supercheck. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The CLI is versioned separately; see [cli/CHANGELOG.md](cli/CHANGELOG.md). Prerelease builds (`-canary.N`) are not listed.

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

## [1.9.0] - 2027-01-03

This release adds on-call, gives you a new Command Center and a one-form setup, and fixes false downtime, wrong alerts and incidents that stayed open.

**Check after this update:**

- **Keyword monitors.** New keyword checks expected the word to be absent instead of present. Open the monitors you created with a keyword and check that setting.
- **Private Agents.** Update them to get the integration fixes below.

### Added

- **On-call.** Page the right person when an incident opens, and the next one when nobody acknowledges it. Schedules rotate and are shared by all projects; each project has its own escalation policies. Set it up in one form and send a test page. Pages arrive by email and in the channels you add to a policy. Also in the CLI (0.10.0) and MCP. The iPhone and Android app is coming soon.
- **Who is told when it fails.** Monitors and jobs show which channels are alerted, which incident opens and who is paged. An incident that pages nobody says why.
- **What broke in a failed run.** A failed run names the first failed test, the reason and the line in its script, with **Open test** and **Run again**.
- **Runbook link.** Add the address of your fix-it steps to a monitor or job. It appears in alerts, on-call pages and the incident.
- **Your own status page address.** Choose the name in front of the domain, such as `acme-status.supercheck.io`. Links you already shared keep working.
- **Check now.** Run a monitor's check without waiting for its schedule, in the app or with `POST /api/monitors/{id}/check`.
- **Search by name.** Cmd+K or Ctrl+K finds monitors, tests, jobs, open incidents, services, status pages, requirements and on-call schedules.
- **More in your lists.** Monitors show their last 24 hours and say when checks have stopped, tests show their last result, and services show their health.
- **Team and account.** Invite several people at once, transfer an organization to another owner, and delete your own account on Supercheck Cloud.
- **Status page posts from the API.** `POST /api/status-pages/{id}/incidents` accepts `sreIncidentId` to link the post to your team's incident.

### Changed

- **Command Center.** The home page now starts with what needs you: open incidents, other problems, service health and who is on call. It replaces the dashboard. Job trends moved to **Runs**, minutes to **Subscription** and coverage to **Requirements**.
- **Setup in one form.** After sign-up, enter a website and an alert email and see the first result. Next steps then guide you to alerts, your team, on-call and a status page.
- **Shorter monitor and job forms.** The first step is enough to save, and less common monitor settings are under **Advanced**. New monitors and jobs start with alerts on. Most monitors created in the app alert after 2 failures, so a short blip pages nobody. Existing ones stay as they are.
- **Invitations.** They say who invited you, your role and your projects. You get one reminder before an invitation expires, you can decline it, and the inviter gets an email when you join.
- **Clearer names.** Connectors are now **Integrations**, and the assistant is **Copilot** everywhere. Every main page explains what it is for.
- **Faster pages.** Public status pages, the Runs and Jobs lists and monitor results load faster, also with a long history.
- **Stricter API and MCP input.** Unknown fields and arguments, and invalid filter values, are refused instead of ignored. So are **SSL Check** on an `http://` address, one-time maintenance windows in the past, targets on a whole-project window and job schedules that never run.
- **Job updates keep what you leave out.** `PUT /api/jobs/{id}` no longer clears a schedule, description or alerts that the request does not mention. To clear them, send an empty schedule or description, or alerts with `enabled: false`.
- **Empty and expected failures.** A job fails when one of its scripts has no test in it. A test marked `test.fail()` passes when it fails as expected.
- **New limits.** A status page can notify its subscribers 20 times in 10 minutes; automatic notices do not count. New saved queries run for at most 10 seconds. Supercheck Cloud refuses new monitors on ports 2379, 2380, 6443, 9100, 9345, 10250 and 10255, which it cannot reach.
- **Plans.** Pro now includes 10 members instead of 25; each further member is $8 per month. Runs that we interrupt are not billed. Evidence briefs need a paid plan, as documented. Job runs past your plan's retention are now removed every hour.

### Fixed

- **False downtime.** A monitor no longer goes down because of a late check, a problem on our side, a slow IPv6 address, a redirect it was told to expect or an unusual but valid URL.
- **Alerts.** You no longer get "Down" after "Recovered", or "Recovered" without "Down". A monitor still down after you resume it alerts again, messages are sent again when a channel is busy, and jobs that could not start now alert you. Failure alerts say what failed.
- **Pages in other tools.** When a monitor recovers, its page in PagerDuty, Jira Service Management, Splunk On-Call, Better Stack or incident.io is resolved too.
- **Incidents.** An incident closes when all of its checks have recovered, and one you reopen stays open. Escalations and reminders survive a restart, and no longer go to suspended people or come from deleted projects.
- **Heartbeats.** Late and failed pings alert more reliably, and a ping is answered within seconds.
- **Runs.** Runs no longer stay on **Running** or **Queued**, and a passed run is no longer shown as failed because its report could not be saved. Error lines match your script, and crashed k6 runs show their log.
- **Job status.** A job shows **Failed** when its run could not start, and keeps its last result when a run is cancelled.
- **Status pages.** Automatic outages follow your monitors, also after a monitor is deleted, paused or resumed. Recurring maintenance is always posted, feeds keep open outages, and more messages use the page's language.
- **AI SRE and Copilot.** Investigations start from the check that failed and use only the current outage. Partial or interrupted answers say so, and confidence is shown only for complete ones.
- **Integrations.** Searches in Datadog, Elasticsearch, New Relic, PagerDuty, Google Cloud, Azure, CloudWatch, GitHub, Loki, Splunk and others return the right results, and say when a result is incomplete or refused.
- **Editing together.** If someone else changed the same monitor, requirement or status page setting, your save is refused and your text stays, instead of undoing their change.
- **Nothing lost.** Forms ask before they drop what you typed, and filters stay when you go back. Lists that could not be loaded say so instead of looking empty.
- **Phones, keyboard and screen readers.** Pages fit a phone screen, dialogs return focus to where you were, and controls have names. Dark mode is easier to read.
- **Telegram.** Channels with a space in the bot token, or a chat ID saved as a number, now receive alerts.
- **API reference.** It now covers variables, analytics, monitor history, report files and other endpoints that were missing.

### Security

- **Former members.** Leaving or being removed from an organization revokes your CLI tokens and connected AI apps there. If you join again, create new ones.
- **Sessions.** Suspending an account, resetting a password or second factor and signing out everywhere end every session of that person.
- **Two-factor codes.** A code from your authenticator app works only once.
- **Secrets.** Secret values are hidden in more places: console output, reports, AI answers, evidence and integration errors, also when they are encoded.
- **Roles.** A lower role in one project is no longer raised when a person's other projects change, and an incident or form can no longer be saved to a project you switched away from.
- **Audit log.** It now records more changes, including trigger keys, tags, organization renames, new members, changes made through the API and refused attempts to reveal a secret.

## [1.8.1] - 2026-12-19

This release adds a warning when a monitor location goes silent, and improves status pages, job navigation and project access, with many fixes.

### Added

- **Silent locations.** A monitor checked from several locations now shows a warning on its page when one location has returned no result for three check intervals while the others keep reporting. The new **Location silent** alert notifies you once, and again when the location reports back. Turn it on or off in the monitor's alert settings.

### Changed

- **Jobs.** Selecting a job in the list opens a side panel with its summary, an **Open job details** button and whether alerts are on. Closing the panel takes you back. The job page links to **View trends**, and the analytics job picker is kept in the page address, with an **Open job** link.
- **Back navigation on runs.** **Back**, the report's back link and the breadcrumb on a run page return you to the page where you opened the run, such as the job. After you delete a run you return there too.
- **Job and analytics numbers.** The job page and the Playwright and k6 analytics tabs use the same rule for pass rate and average duration, and cancelled runs are left out.
- **Status page subdomain check.** The public subdomain lookup returns only the page's status, no longer its ID, and asks an address that sends too many lookups to wait before trying again.
- **Status page subscriptions.** Visitors on a shared network can subscribe more often before the limit applies. A new subscriber and its component or incident choices are saved together, so a failed save no longer leaves a subscriber for every notification, and a component deleted while the dialog is open asks the visitor to reload.
- **Status page appearance.** Incident pages use the page's custom colours, the status badge text keeps readable contrast, feed labels follow the page language, and the unsubscribe and verify pages use the page language and text direction. The incident subscriptions switch is disabled with a hint while page subscriptions are off.
- **Status pages.** Public status and incident pages refresh every minute while the tab is visible, and at once when a visitor returns or reconnects. Maintenance windows show **Under Maintenance** instead of an impact level, incident severities have distinct colours and labels, and resolved incidents show how long they lasted. Runs of days without incidents in **Past incidents** collapse into one row, the subscribe dialog shows fewer choices, and new email subscribers get the page logo in their first verification email.
- **Custom domains.** An unverified claim on a custom domain expires 7 days after it was made. The owner of a domain can take it over from another status page by adding the ownership record shown in the status page settings. A verified domain whose ownership record has been missing for 7 days in a row is released, so its next owner can claim it.
- **Saved diagnostic queries.** AI SRE saved queries are checked when you save them against the limits agents apply: 10 rows, 256 KB and 15 seconds. Existing queries over the limits still run, cut to the limits.
- **Plan page.** The plan page shows your trial or subscription status as a coloured badge, and its buttons match the pricing page.
- **Longer names in the dashboard.** Dashboard forms accept the same lengths as the API and CLI, so anything created from the CLI can be edited in the dashboard.
- **MCP.** `get_monitor` and `list_monitors` return `silentLocations`, `list_deployments` accepts up to 200 results, and `update_incident` no longer offers `resolved` (use `resolve_incident`).
- **Sign-in.** Sign-in shows clearer messages for common provider errors and expired verification links.

### Fixed

- Two notification channels added to a monitor at the same moment can no longer go past the channel limit.
- **Heartbeat monitors.** After a missed heartbeat and a recovery, the next missed ping now alerts on time, including for cron schedules with uneven gaps.
- **Job alerts.** When an older run passes after a newer run has failed, the job's incident stays open and no success alert is sent.
- **AI endpoint monitors.** A timeout above 300 seconds saved by an older version is now capped, so slow checks no longer show up as missing results.
- Blocked runs now show when they were blocked.
- **Requirements.** Users who can't upload or delete requirement documents, or delete requirements, no longer see those buttons. If tags fail to save, the form now says so instead of reporting success. Opening a link to a requirement far down the list works, and deleting a requirement from its side panel asks for confirmation once.
- The header's running and queued counts no longer show an older result after a quick refresh.
- **Fewer false Down alerts.** HTTP, website and port monitors retry once after a DNS failure or an unreachable network before marking the target down.
- CLI tokens can upload status page logos, favicons and covers again.
- Resending the webhook verification challenge from **Subscribers** now carries the subscriber's stored signing secret to its endpoint and shows it once to the admin. A new secret is issued only when the stored one cannot be read.
- **AI Fix** only runs on reports from your active organization.
- Resending an invitation is limited to a few times in a row, even under load.
- Re-subscribing a quarantined or unsubscribed webhook endpoint no longer changes it until the endpoint passes the verification challenge.
- **Notification tests.** Testing a Slack, Telegram or Discord channel now stops after 10 seconds if the service does not answer.
- **Status page Slack alerts.** Incident text containing `<!channel>` or links is now shown as plain text instead of notifying the channel.
- **Subscriber verification emails.** Resending a verification email now reports a failure when the email cannot be sent, and the previous link keeps working. Addresses that cannot receive email are no longer left pending.
- **Status badge.** The badge shows maintenance as soon as a maintenance window starts, like the status page.
- **MCP connectors.** A tool discovery that no Private Agent picks up in time is cancelled instead of running later.
- **Maintenance windows.** Editing a window's title or description now updates its status page post.
- **Test tags.** Adding a tag with an invalid ID returns a clear error.
- **Status page uptime.** A day when a component's monitors were only in maintenance now shows as no data instead of 100% when the component uses the weighted average method. Monitor history also matches the monitor page and status pages for days when the uptime calculation fell behind.
- **Dashboard uptime.** The dashboard's uptime and 30-day trend now count one check per cycle, judged by the monitor's region rule, so they match the monitor page and status pages. A maintenance-only day shows no data instead of 100%.
- **Cancelled runs.** Runs you cancel no longer count as failures in the dashboard or the Playwright and k6 analytics, and they are left out of the pass rate. They still count in total runs.
- **Status page images.** Images are now removed when you replace them, reset a status page's branding, or delete the status page. Old logos are trimmed to the newest three.
- **Monitor alerts.** A late result from a region that missed the deadline no longer hides the failure alert of a single-location monitor, a missed check inside a maintenance window no longer sends a recovery alert, and pausing a monitor stops its pending alert.
- **Duplicate monitor results.** A check is recorded and alerted on once, even when it is delivered twice.
- **Incident resolution with recovery alerts off.** When a monitor or job has recovery alerts off and its incident resolves itself, the channels that got the failure alert are now told it resolved.
- **Reopening a public incident.** Posting an update that moves a resolved status page incident back to an open status now says it reopened the incident, in the dashboard, API, CLI and audit log.
- **Ping, port and SSL checks** now time out when a host name takes too long to resolve, instead of waiting without limit.
- **Deleting a monitor.** Deleting a monitor while a status page incident is posted for it no longer fails with "Could not delete. Please try again."
- **Notification channels.** **Last used** also counts incident reminder, escalation and fallback pages. An email channel whose addresses are all undeliverable is no longer reported as delivered.
- **Run test count.** **Tests Executed** shows the tests the run actually executed.
- **Playwright analytics.** The p95 duration is calculated over every run in the period, not only the runs listed.
- **Investigation feedback.** An unsaved verdict and note stay when the panel reloads.
- **Similar incidents.** The duplicate warning for an open incident matches whole words and needs two shared title words.
- **Live run updates.** A run page stops reconnecting after repeated failures and refreshes once.
- **Subscribers.** If **Subscribers** fails to load, it shows an error with **Retry** instead of empty stats. Quarantined subscribers also sort and export as quarantined.
- **Status page accessibility.** Screen readers read each day's date, uptime and incidents, and the tooltip shows on focus or tap. The playground on a small screen says it needs a wider screen.
- **Status page feeds.** An incident opened more than 90 days ago and resolved inside the window is listed on the day it was resolved.
- **Header bars.** The **Running** and **Queued** bars show empty when capacity is 0.

### Security

- **Webhook subscriber URLs.** Status page viewers now see only the beginning of a webhook subscriber URL (for example `https://example.com/…`), since the path or query may carry a token. Editors and admins still see the full URL.
- **Webhook URLs in logs.** Webhook test logs and audit entries no longer include the full webhook URL.
- **Secret rotation audit.** Rotating a subscriber's webhook signing secret is recorded in the audit log.
- **Webhook signing secret.** When a visitor subscribes a webhook, the signing secret is sent only to the subscriber's endpoint and is no longer returned to the browser.
- **Project access.** Project admins and project editors can no longer see or open projects they are not assigned to. Project viewers, organization admins and owners are unchanged.

## [1.8.0] - 2026-12-11

This release adds two-factor authentication, deploy tracking, status page incidents from CI and a setup guide, and makes runs, monitors and alerts more reliable.

### Added

- **Two-factor authentication.** Protect your account with an authenticator app and backup codes. Turn it on under **Account → Security**.
- **Deploy tracking.** Record deploys from CI, the API or `supercheck deployments` (CLI 0.8.0). Service pages list recent deploys, and AI SRE investigations take them into account.
- **Status page incidents from CI.** Post, update and resolve status page incidents from the API or `supercheck status-incident` (CLI 0.8.0), and record a past outage with its start and end times.
- **Automatic status page incidents.** Set an impact level and a subscriber-notification choice for each component.
- **HTTPS for custom status page domains.** Status pages on your own domain get a certificate automatically. Point the domain's CNAME at the address in the status page settings, then select **Verify DNS**.
- **Setup guide.** A **Setup guide** button in the top bar shows your setup progress and opens the checklist in a side panel, in place of the dashboard card.
- **Help menu.** The sidebar's Help menu links to the docs and the changelog and shows the app version.
- **Trial emails.** A new trial gets a welcome email, a tip on day 3 and a reminder 3 days before it ends, in place of the halfway email.
- **Sign-up question.** The welcome step asks how you heard about Supercheck. Answering is optional.

### Changed

- **Monitor response time.** For a monitor checked from several locations, **Current** shows the average of the latest check in each location, and a tooltip lists them.
- **CLI logout.** `supercheck logout` revokes only the token it signed in with. Job trigger keys and tokens created with it keep working, so CI pipelines are not broken.
- **API requests.** A request body must be a JSON object, an oversized body answers `413` with the limit, and a well-formed ID that does not exist answers `404`.
- **Check timeouts.** Monitor check timeouts are capped at 300 seconds.
- **MCP tools.** Every MCP tool describes the shape of its result.
- **Maintenance windows.** A maintenance window shows as one compact time range, with the date and time zone named once.

### Fixed

- **Run status.** Cancelled runs show as cancelled, and failed runs show a readable reason instead of a false report timeout.
- **k6 runs.** Very short k6 runs have a report and console log, and a k6 script that never ends is stopped at its planned duration.
- **Heartbeat state.** A heartbeat monitor shows up or down as soon as a ping arrives, including a `/fail` ping.
- **Monitor checks.** A check always uses the monitor's current target, and a slow AI endpoint or website check is no longer marked missing in a region.
- **Monitor input.** Names, request headers and URLs with embedded credentials are checked when you save the monitor.
- **Monitor page.** The monitor detail page loads without shifting.
- **Tables.** List tables size their columns to fit the page, so the title no longer takes most of the width and desktop tables do not scroll sideways.
- **Incidents and maintenance.** Incident numbers, maintenance targets and removed monitors are handled the same way in the app, API and MCP.
- **Status page notifications.** Subscriber notifications retry for about 30 minutes, so a short outage of the receiving endpoint no longer drops them.
- **Microsoft Teams.** A Teams channel whose webhook no longer exists fails **Test connection** and alert delivery with a clear message.
- **Alert history.** Alerts from a deleted monitor or job stay in the alert history.
- **Run details.** Run details link to the console log, and the failure reason names the first failing test.
- **Requirement coverage.** Coverage refreshes after a k6 job runs.
- **Connector errors.** A failed connector check shows a short TLS message instead of raw OpenSSL text.
- **Audit log.** Notification channel changes and test runs started from the API or CLI are recorded.
- **Limits and usage.** Draft status pages no longer count toward the status page limit, and usage no longer counts deleted projects.
- **Speed.** Pages that refresh often, such as an open monitor, respond faster.

### Security

- **Secrets in logs.** A script that prints its environment no longer writes encoded secrets to the run log.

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

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/v1.9.0...HEAD
[1.9.0]: https://github.com/supercheck-io/supercheck/compare/v1.8.1...v1.9.0
[1.8.1]: https://github.com/supercheck-io/supercheck/compare/v1.8.0...v1.8.1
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
