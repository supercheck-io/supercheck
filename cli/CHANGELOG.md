# Changelog

Notable changes to `@supercheck/cli`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Server changes are listed in the [Supercheck changelog](https://github.com/supercheck-io/supercheck/blob/main/CHANGELOG.md).

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

## [0.10.0] - 2027-01-03

This release adds on-call commands, runbook links and tab completion, and makes `diff` and `deploy` safer. Some commands behave differently, so read **Changed** before you update scripts. On-call and status page addresses need Supercheck 1.9.0.

### Added

- **On-call commands.** Manage shared organization schedules, cover, project escalation policies and paging with `supercheck on-call` and `supercheck incident paging/escalate/pass`. Each project chooses which severities page someone. Config deploys and teardown preserve shared schedules. `on-call log` says which pages were sent together. A policy step `next:<schedule>:<wait>` pages the next person in turn. `incident paging` also says why nobody was paged.
- **Status page address.** `address` in `statusPages` sets the name in front of the status page domain.
- **Runbook link.** `monitor create` and `monitor update` take `--runbook-url`, and monitors and jobs take `alertConfig.runbookUrl` in `supercheck.config.ts`.
- **`job get --include-script`.** Prints the decoded script of each of the job's tests. Supercheck tokens and credentials in URLs are masked unless you add `--show-secrets`; other secrets written in a script are not, so treat the output as sensitive.
- **More fields in `monitor update`.** `--port` and `--protocol` change a port check, and `--test-id` links a synthetic monitor to another test.
- **Service names in `maintenance`.** `--service` takes a service name or ID in `maintenance create`, `update` and `list`.
- **Tab completion.** `supercheck completion bash`, `zsh` or `fish` prints a script that completes commands, options and their fixed values.

### Changed

- **`job get` leaves out test scripts.** They were printed Base64-encoded. Add `--include-script` to get them, now as plain text, including with `--json`.
- **`job keys delete` asks for confirmation.** Add `--force` in scripts and with `--json`, as for `token revoke`.
- **Options that had no effect are refused.** These used to be ignored, and now fail with the reason:
  - `monitor create` and `monitor update`: `--url` on synthetic tests and heartbeats, `--timeout` on heartbeats, `--test-id` on other types than synthetic tests, `--method` on types other than HTTP and website, `--body` with a method that sends no body, and an empty `--prompt`.
  - `maintenance create` and `maintenance update`: `--days`, `--day` and `--until` when they do not fit the `--repeat` value. `maintenance update` without `--repeat` uses the saved one.
- **Values are checked before anything is sent.** `maintenance --duration` takes 5 minutes to 7 days, `maintenance extend --by` 1 minute to 7 days, `test status --idle-timeout` at least 10 seconds, and the times of `deployments record` and `deployments list` must be ISO 8601, in local time when they have no time zone. `test create` and `test update` refuse an empty script, and `discover` a `--root` that is not a folder.
- **Clearer errors.** A failed request starts with the server's reason, lists the fields it rejected and suggests a next step where there is one. The JSON output is unchanged.
- **`diff` and `deploy` list what is not in your config.** Resources that exist only in the project were left out of the plan, which could read "Everything is in sync". They are still kept unless you use `--delete`.
- **Configs without a full `tests` section.** Test files in the default `_supercheck_/` folders are now found by every command, also when the config sets only `playwright` or only `k6`. Before, `deploy` left them out and `deploy --delete` planned to remove all remote tests. Run `supercheck diff` before your first deploy: old local files can replace newer scripts in the project.

### Fixed

- **`defaults` in the config.** Nothing ever used `defaults.runLocation` and `defaults.timeout`. The CLI now says so; the config still loads.
- **Terminal control characters.** Names from the server are printed without terminal control characters.
- **`upgrade --json`.** Only the JSON is printed on stdout. What the package manager prints goes to stderr.
- **Ctrl+C during `deploy`.** The change in progress is finished and saved before the CLI stops, so the next deploy continues where this one ended. Before, that deploy stopped with `UNMANAGED_RESOURCE`. Press Ctrl+C again to stop at once.
- **Resources deleted and made again in the app.** `diff` and `deploy` stop when a resource of the same name exists under another ID. Before, `deploy` made a second monitor, or failed with `409` every time.
- **`UNMANAGED_RESOURCE` says what to do.** The error shows the ID of the existing resource and where to put it.
- **Job schedules that never run.** `validate`, `diff` and `deploy` now refuse a `cronSchedule` for a day that does not exist, such as `0 0 31 4 *`. The server refuses it too.
- **Monitor settings the server refuses.** `validate`, `diff` and `deploy` now report a ping or port target that is not a hostname or IP address, a username or password in a monitor URL, a synthetic monitor without `testId`, and missing `config.mcp` settings of an MCP monitor. Before, a deploy stopped halfway.
- **Two people changing the incident policy.** `incident policy set` stops with a message when someone else changed the policy at the same moment, instead of undoing their change. This needs a server with the same fix.
- **Local Playwright runs in folders with special characters.** `test run` and `job run --local` find the tests when the folder name contains characters such as `(`, `[` or `+`, and with Windows paths. They used to stop with "No tests found".
- **Windows line endings.** `diff` and `deploy` no longer list a test as changed only because its file has Windows line endings.
- **`maintenance create --until none`.** It is accepted and means no end date, as in `maintenance update`. It was sent as a date and refused. An empty `--until` is now refused, instead of repeating with no end date.
- **Testing a channel before saving it.** `notification test --type <type> --payload <json>` no longer fails with an invalid ID error.
- **Uptime in `dashboard`.** Uptime is shown as a number instead of a date in 1970.
- **Credentials in test scripts.** `test get --include-script`, `test create` and `test update` with `--json` mask credentials in URL query strings, as the table output already did.
- **Logins in URLs.** Output masks a username and password in more forms of a URL, such as one without `//`.
- **`var set` and secrets.** An update without `--secret` no longer turns a variable that someone else made secret back into plain text.
- **Color-only tag updates.** `tag update --color` no longer undoes a rename made at the same time. Servers up to 1.8 still need the name, so the CLI sends the current one there, as before.
- **Monitor locations after `pull`.** `deploy` no longer switches off a monitor's selected locations when the config came from `pull`, and `diff` no longer lists them as changed when the config sets the defaults. If a deploy has already switched them off, deploy again with a config that still lists the locations.
- **Synthetic monitors after `pull`.** `deploy` can link a pulled synthetic monitor to another test. Before, `diff` kept listing its `target` as changed after every deploy.
- **Rate limit reasons.** When the server refuses a request with `429`, the CLI shows the reason it gave. With `--json` it is in `details`.
- **Skipped file variables.** `pull --json` and `pull --dry-run --json` list file variables in `skippedResources`.
- **`logout --json`.** The output has a `note` when the key was not revoked and may still be valid, as the text output already said.
- **Rejected trigger keys.** `job trigger` now points to `SUPERCHECK_TRIGGER_KEY` when the trigger key is rejected, instead of asking you to sign in again.
- **Long AI answers.** `sre ask` and other AI commands no longer time out while the AI is still thinking. An answer that reached its length limit is printed with a note.
- **Unknown incidents in `sre ask`.** The command now names an incident it cannot find.
- **Unusual test titles after `pull`.** A test whose title starts with `{`, contains `*/` or has a line break is no longer listed as changed after every `pull`, and its title line is no longer stored in the script again on each deploy. `@tags` and `@type` lines in a script edited in the app, which the test itself does not have, are left out of the pulled file, so the next deploy does not apply them.
- **Empty and padded texts.** `diff` no longer keeps listing a variable or monitor with an empty `description`, or an alert message that ends with a line break.
- **Status pages from the app.** `validate`, `diff` and `deploy` accept a pulled page with two components of the same name, which the app allows. Spaces around its texts no longer show as a change. When one of the two was deleted and made again in the app, `diff` and `deploy` ask you to pull first, so the new one is not overwritten.
- **Reasons in `destroy`.** A resource that the server refuses to delete is listed with the reason, for example a test that a job still uses.
- **`run stream` without a server.** It fails after a few tries when the server cannot be reached. Before, it kept trying for 30 minutes without a message.
- **Sign-in pages in `requirement export`.** When a proxy answers with a web page, the command fails instead of saving that page as the CSV.
- **Empty `@title` lines.** A test file with an empty `// @title` is named after the file. Before, it took the next line of the script as its title and ignored the annotations below.
- **Unknown IDs in `analytics`.** `--job`, `--left-run` and `--right-run` report a job or run that does not exist as not found and exit with code `4`, instead of showing zeros. A job of the other type points to the right command.
- **Warnings in `pull --json`.** The result and the `--dry-run` preview have a `warnings` list, for example for a monitor whose credentials were redacted and must be restored before you deploy. Only the text output showed them.
- **Secret values that are not deployed.** `diff` and `deploy` now name the secret variables whose value in your config or environment they did not compare or send, and list them in `secretsNotCompared` with `--json`. This was skipped without a message. Another change to such a variable, for example its description, no longer overwrites the stored value. To rotate a secret, use `supercheck var set <key> --secret --value-stdin`.
- **Renamed test files.** A test file that you rename or move keeps its test when its title is unchanged. Before, every deploy stopped with `UNMANAGED_RESOURCE` until the test's ID was in the file name.
- **Fewer half-applied deploys.** `diff`, `deploy --dry-run` and `deploy` now check every new or changed resource first, list the problems they find and exit with code `3` before anything is written. This covers monitor and job settings, cron schedules, locations, notification providers, requirement tags, and references to unknown providers or tests. A resource that already exists under the same name now stops `diff` too. The server can still refuse a change for a reason the CLI does not check, and the changes made before it stay.
- **New jobs with alerts on.** `deploy` turns on `alertOnFailure` for a new job when the config omits it, as the dashboard does. Before, a job from `pull` could not be created again because the server refused it.
- **`validate` and `config validate` check jobs and notification providers.** A bad cron schedule, a test that is listed twice or has the wrong type, and a webhook URL without `https://` are errors on a new resource and warnings on one that is deployed already, which has an `id` or is in the state file. New monitors are also checked for a timeout over 300 seconds, a port check without a `protocol`, and alerts without an alert type. Monitor rules that were stricter than the server's are relaxed.
- **Tests deleted while their file was still there.** `deploy --delete` now stops and names the file when a test it would delete still has one: an empty or unreadable file, one in a folder such as `build` or `vendor`, or one that `testMatch` does not cover. It also stops when it cannot read a folder of the project that may hold the file. `diff --delete` shows the same error. Before, the test was deleted. Empty test files and folders that cannot be read are now reported.
- **`testMatch` patterns.** Patterns that start with `./` or use `{pw,spec}` now find your test files. Run `supercheck diff` before the first deploy: old local files replace newer scripts in the project. A pattern with other special syntax that matches nothing gives a warning.
- **Test files on Windows.** `deploy`, `diff` and the other commands find your test files on Windows. Before, `deploy` left them out and `deploy --delete` planned to remove all remote tests.

## [0.9.0] - 2026-12-19

This release adds `tag update`, lets `var upload` replace a file variable, and fixes alert settings and validation.

### Added

- **`tag update`.** `tag update <id> --name <name> --color <color>` renames a tag or changes its colour. Pass either option or both.
- **`var upload` replaces a file variable.** Uploading a file to a key that already holds a file variable replaces it instead of failing, and `--json` reports `action` as `updated` or `created`. A key that belongs to a variable that is not a file still fails.

### Changed

- **Unknown `alertConfig` keys.** The CLI warns and names any key it does not recognise in a monitor's or job's `alertConfig` when it loads your config. The keys are kept, so pulled configs keep working.

### Fixed

- **Tag validation.** `tag create`, `tag update` and the config `tags` schema reject names outside 3–20 letters, numbers, underscores and hyphens, and colours that are not `#RRGGBB`, matching the API.
- **Variable config validation.** The config `variables` schema checks the API key rules, reserved names, value length and description limit. File variables are managed with `var upload` and skipped by `pull`.
- **Status page branding and timezone.** Config branding colours accept `#RGB` as well as `#RRGGBB` without showing a change on every `diff`, and `timezone` must be an IANA time zone.
- **Job config limits.** Config jobs cap `description` at 2000 characters and `tests` at 50, matching the API.
- **JSON validation output.** `validate --json` and `config validate --json` include config `warnings` on success and list monitor problems in `details.problems` on failure.
- **Duplicate config warnings.** The unknown `alertConfig` key warning prints once per run in `validate`, `config validate`, `diff` and `deploy --dry-run`.
- **Tag IDs.** `tag update` and `tag delete` output the canonical tag ID instead of the ID as typed (for example upper-case).
- **Missing incidents.** Incident commands by number report a missing incident as `NOT_FOUND` (exit `4`) instead of `COMMAND_FAILED`.
- **`--ssl-alert` validation.** `monitor create` and `monitor update` accept `--ssl-alert` only for website monitors with the SSL check and alerts on, and name the missing flag otherwise.
- `validate` and `config validate` now report a published status page without components, duplicate component names and unknown monitor config keys, as deploy does.
- `status-incident update` prints "Incident reopened" when the update reopens a resolved incident.
- **Variable values.** `var set` rejects values over 10,000 characters before calling the API, whether passed as a value or with `--value-stdin`.
- **Monitor frequency validation.** `validate` reports `frequencyMinutes` outside 1–1440 minutes (1–44640 for heartbeat monitors) and synthetic monitors under 5 minutes, as the API does.
- **Alert flags round-trip.** `pull` keeps `alertOnFailure: false` (monitors and jobs) and `alertOnRecovery: false` (monitors); before, they were dropped, so deploying the pulled config turned those alerts back on. A monitor update whose config has an `alertConfig` now sends the default for each alert flag it leaves out, so `plan` and the deployed monitor agree.
- **`var download --json`** returns the file base64-encoded inside the JSON; before, the raw file was printed ahead of the JSON.
- **`login --token`** clears the organization and project saved by an earlier browser login, so `init` and `pull` no longer fall back to them.

## [0.8.0] - 2026-12-11

This release adds deploy tracking, status page incident commands and monitor flags.

### Upgrade notes

- **Server version.** `deployments`, `status-incident`, `incident resolve --publish` and the `logout` report of kept keys need Supercheck 1.8.0 or later.

### Added

- **Deploy tracking.** `deployments record` records a deploy of a service, filling in the commit, author, run link and run reference in GitHub Actions and GitLab CI. `deployments list` lists recorded deploys.
- **Status page incidents.** `status-incident create`, `update` and `resolve` post and update public incidents, notifying subscribers only with `--notify`. `create --started-at --resolved-at` records an outage that already ended, without notifying subscribers.
- **`incident resolve --publish`.** Also publish the resolution to every linked status page with an open public incident, and print the pages that updated. Off by default.
- **Monitor flags.** `monitor create` and `monitor update` take `--location` and `--location-strategy`, website SSL flags (`--ssl-check`, `--ssl-warning-days`, `--ssl-alert`), `--request-header`, `--body`, `--body-file`, `--expected-status`, `--keyword`, `--keyword-absent`, and alert flags (`--alerts`, `--failure-threshold`, `--recovery-threshold`, `--notify`, `--incident`, `--incident-severity`).
- **Start now.** `maintenance create --start now` starts the window immediately, and `--json` returns its `id`.
- **`validate` checks monitors.** `supercheck validate` also checks the monitors in the config offline and lists every problem.

### Changed

- **`logout` reports kept keys.** When CLI tokens or trigger keys created with the token stay active, `logout` says how many and where to revoke them; `logout --json` adds them as `kept`.

### Fixed

- **Script validation messages.** `validate`, `test validate`, `deploy` and `job` commands show the server's explanation of a script error instead of a generic request failure.
- **Monitor create help.** `monitor create --help` states the default incident and alert settings.
- **Flaky connections.** Requests that fail before they are sent (connect timeout, refused, DNS) are retried, writes included. A read request that times out is retried once; file and export downloads are not.
- **Monitor method.** `monitor create` no longer adds `method` to ping, port and synthetic monitors.
- **`plan` output.** `plan` no longer shows the reason as a status or repeats the status.
- **Exit codes.** An option value outside its choices, such as `run list --status nope`, exits `1` with `INVALID_ARGUMENT`. `whoami --json` reports `status` for a rejected token, like other commands.
- **Confirmation errors.** `maintenance delete`, `incident resolve` and `upgrade` without `--force` (or `--yes`) in a non-interactive session now fail with `CONFIRMATION_REQUIRED` and the command to re-run, like other commands.
- **Output streams.** `whoami` and `doctor` print to stdout, and `health --url` checks the URL before connecting.
- **Cancelled runs.** Run lists and filters report cancelled runs consistently.
- **Heartbeat status in JSON.** `monitor list --json` and `monitor get --json` report a heartbeat's live state, as the table does, instead of a status that lagged until the next check.
- **Pull preview types.** `pull --dry-run` shows each test's real type instead of always `playwright`.
- **`init` next steps.** A signed-in user is no longer told to run `supercheck login`.

## [0.7.0] - 2026-12-05

This release adds incident notes, status changes and post-mortem saves, and heartbeat cron schedules with exit-code pings.

### Upgrade notes

- **Server version.** The new incident and heartbeat options need Supercheck 1.7.0 or later.

### Added

- **Incident notes, status and post-mortems.** Save incident notes, change status and edit post-mortem sections from the CLI.
- **Heartbeat cron.** Create heartbeat monitors with cron schedules and a time zone, and send a ping with an exit code.

## [0.6.0] - 2026-12-03

This release adds heartbeat and MCP monitors, the AI endpoint preset, agent tests, incident and maintenance commands, and PagerDuty channels.

### Upgrade notes

- **Server version.** The new commands need a server released after 1.6.0; older servers report that they are too old.

### Added

- **MCP monitors.** `monitor create --type mcp_server` covers login, required tools and an optional tool call; pull and diff round-trip its config.
- **AI endpoint preset.** `monitor create --preset ai-endpoint` checks an OpenAI-compatible API, with first-token, model-change and token-use warnings.
- **Heartbeat monitors.** Create, update and reveal heartbeat monitors, and send pings with `heartbeat ping` without signing in.
- **Incident commands.** Create incidents, manage the reminder and escalation policy, list affected resources and print post-mortems.
- **Maintenance commands.** List, create, extend, end, cancel and delete maintenance windows from scripts.
- **Notification testing.** Send a test page through a saved channel, including PagerDuty with a routing key kept out of arguments.
- **Agent tests.** Create agent tests, deploy them from a typed file, and refuse them for local runs.
- **Run checks and ship guide.** `job run --wait` waits for a cloud run, and `skills ship` tells coding agents to run one after deploy.

### Changed

- **Logout.** `logout` revokes the stored key on the server before removing it; `--keep-key` keeps the old behavior.
- **Breaking output changes.** `test create --json` and `test update --json` print the test object, and heartbeat ping URLs are left out of JSON and quiet output.

### Fixed

- **Pull and deploy.** `pull` keeps secret references, skips resources this version cannot read and reports them, and deploy errors show the server's validation message.

## [0.5.0] - 2026-11-05

This release adds project, analytics, variable, token and run commands, and makes deploy safer and quieter.

### Upgrade notes

- **Config arrays.** `monitors` and `statusPages` must be inline arrays, and a job `status` is rejected; remove them from your config.
- **Resource ids.** Config and state file ids must be UUIDs; server-issued ids already are.
- **Plain HTTP.** The CLI no longer sends your token over plain HTTP except to localhost, and an empty server URL is treated as unset.

### Added

- **Project and run commands.** `project list`, `project members`, `analytics playwright|k6`, `dashboard` and `run delete`.
- **File variables.** `var upload` and `var download`.
- **CLI tokens.** `token list|create|enable|disable|revoke`.
- **Requirement priority.** A requirement's priority can be cleared, which needs Supercheck 1.5.0 or later.

### Changed

- **Tags.** `test tag add` and `test tag remove` change one tag at a time; older servers replace the whole set.
- **Exit codes and schema.** Update commands exit when no field is given, and `schema config` describes constraints in the new validation format.

### Fixed

- **Deploy safety.** Unresolved job test references and resources with too many tags are rejected before writing, and destroy removes resources before tags.
- **Login and output.** Login polling and authentication guidance are fixed, and piping into a short-lived command no longer crashes.

### Security

- **Dependency.** `zod` is updated for a security fix.

## [0.4.0] - 2026-10-26

Requirements, status pages, test priority and tags work from the terminal and as code.

### Upgrade notes

- **Server version.** Requirements, status page writes and monitor tags need Supercheck 1.4.0 or later; older servers stop before writing.
- **Environment.** CLI credentials and proxy settings are no longer read from a project environment file; export them in your shell or CI instead.

### Added

- **Browser sign-in.** Approve a short code in the browser instead of copying a token; headless and account-switch options are included.
- **Guided setup and agent guides.** Onboarding, discovery, linking, planning, CI setup and bundled guides for coding agents.
- **`deploy --verify`.** After a deploy, run each new or changed browser test once and wait for the result.
- **Requirements.** Requirements can be managed from the CLI and as code, with coverage and export.
- **Status pages as code.** Settings, branding, notifications and components with monitor references.
- **Test priority, tags and jobs.** Set test priority and tags, replace a job's tests, and run stricter diagnostics.

### Changed

- **Status page notifications.** Notification flags have no defaults, so an omitted flag leaves the remote value unchanged.

### Fixed

- **Pull safety.** Pull stops rather than rewriting a config when the server lacks requirements, writes tags for every test, and refuses unsafe destinations.
- **Job updates and locks.** Invalid test ids and cron expressions are rejected before writing, and interrupted deployment locks are recovered.

### Security

- **Output and export.** Export never overwrites a file without confirmation, and JSON errors carry consistent codes.

## [0.3.2] - 2026-10-18

0.3.1 was not published; its changes ship in 0.3.2.

### Upgrade notes

- **Server compatibility.** k6 scripts without a default export or scenarios entry point are rejected once the server is upgraded.

### Added

- **Agent workflows.** Offline guides, local and cloud test execution, waiting on runs, and clearer JSON plans and results.
- **`init` prefills the project.** It fills in the authenticated organization and project and records missing dev dependencies.

### Changed

- **License.** The CLI is Apache-2.0, with the license and notice included in the package.

### Fixed

- **k6 detection.** Identical script content can be parsed repeatedly, and syntax diagnostics are kept.
- **Streams and incidents.** Triage no longer times out early, interrupted streams exit non-zero, and resolving an incident requires `--force` non-interactively.
- **Credentials and output.** Discord, Teams and webhook credentials are redacted while monitor URLs and non-credential headers stay visible.

### Security

- **Pull hardening.** Pull accepts only UUID test ids, keeps writes inside the project, and never sends an empty secret value.

## [0.3.0] - 2026-10-07

### Upgrade notes

- **Server compatibility.** Matching app and worker updates improve secret-safe console streaming and keep k6 threshold results when HTML export is unavailable.

### Added

- **Investigation status.** `sre status <runId>` shows an investigation's lifecycle.
- **Clearer output.** `--wide` and `--no-color`, readable detail tables, labeled narratives and elapsed progress.
- **Safer sync and pulls.** Deploy and diff keep remote resources unless `--delete` is given, and pulls preview their changes.

### Fixed

- **Reliability.** Terminal hangs, duplicated progress, truncated ids, color escapes and unclear login and network errors are fixed.

## [0.2.1] - 2026-10-06

### Changed

- **Incident references.** Incident and AI SRE commands accept incident numbers as well as UUIDs.
- **Login.** Login keeps the correct API URL and supports read-only authentication.
- **Exit codes and JSON.** Failed executions and interrupted streams return failing exit codes, and JSON streaming is newline-delimited.
- **Monitors.** Synthetic and port-check monitors can be created, with input validation.
- **Compatibility.** Older servers resolve incident numbers among their newest 500; updating the CLI does not update app or worker deployments.

## [0.2.0] - 2026-09-11

### Added

- **AI SRE.** Incident, service and investigation commands.

### Fixed

- **Uploads and drift.** Test-source uploads and notification configuration drift detection are improved.

## [0.1.3] - 2026-06-26

### Fixed

- **Notification secrets.** Secrets are preserved during configuration pull, diff and deploy.

## [0.1.2] - 2026-03-21

### Added

- **First release.** First tracked release of `@supercheck/cli`.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/cli-v0.10.0...HEAD
[0.10.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.9.0...cli-v0.10.0
[0.9.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.8.0...cli-v0.9.0
[0.8.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.7.0...cli-v0.8.0

[0.7.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.6.0...cli-v0.7.0
[0.6.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.5.0...cli-v0.6.0
[0.5.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.4.0...cli-v0.5.0
[0.4.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.3.2...cli-v0.4.0
[0.3.2]: https://github.com/supercheck-io/supercheck/compare/cli-v0.2.1...cli-v0.3.2
[0.2.1]: https://github.com/supercheck-io/supercheck/releases/tag/cli-v0.2.1
