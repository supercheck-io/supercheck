# Changelog

Notable changes to `@supercheck/cli`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Server changes are listed in the [Supercheck changelog](https://github.com/supercheck-io/supercheck/blob/main/CHANGELOG.md).

## [Unreleased]

### Added

- `incident note <ref> "<text>"`, `incident status <ref> <status>` and `incident postmortem-save <ref>` (`--summary`, `--impact`, `--timeline`, `--root-cause`, `--contributing-factors`, `--follow-ups`; sections you do not pass are kept). They need a server released after 1.6.0.
- Heartbeat cron schedules: `monitor create` and `monitor update` take `--cron` and `--timezone`, and `heartbeat ping` takes `--exit-code <n>`.

## [0.6.0] - 2026-12-03

This release adds heartbeat and MCP monitors, the AI endpoint preset, agent tests, incident declaration, reminders and escalation, maintenance windows and post-mortems, and PagerDuty notification channels.

### Upgrade notes

- **Server version.** The new commands need a Supercheck server released after 1.6.0. Against 1.6.0 or earlier, `incident` and `maintenance` commands say the server is too old, and other new commands fail with HTTP 404. Update a self-hosted server first; Supercheck Cloud already has them.

### Added

- MCP monitors: `monitor create --type mcp_server --url <url>` with `--secret`, `--header`, `--protocol auto|2025|2026`, `--require-tool`, `--call-tool`, `--call-args`, `--expect` and `--slow-ms`. Monitors-as-code round-trips `config.mcp`; pull and diff drop the worker-owned `mcpState`. Warnings `mcp_tools_changed` and `mcp_slow` are on by default.
- AI endpoint preset warnings: `--warn-first-token-ms` and `--warn-tokens`. Warnings `ai_slow_first_token`, `ai_model_changed` and `ai_tokens_high` are on by default.
- `incident policy get|set`: reminders until someone acknowledges (`--first-reminder`, `--repeat`, `--max`) and one escalation step (`--escalate-after`, `--escalate-channel`, `--escalate-member`).
- `notification test <id> [--resolve]` sends a test page, or its resolve event, through a saved channel. `notification list` shows each channel's health.
- `incident resources <id>` lists an incident's affected services and monitors, and changes them with `--add-service`, `--remove-service`, `--add-monitor` and `--remove-monitor`.
- `incident postmortem <id>` prints the post-mortem as Markdown, or as JSON with `--json`.
- `maintenance update <id>` (`--until none` removes a series' end date), `maintenance list --service <id>` and `maintenance extend <id> --to <time>`.
- Agent tests: `test create --type agent`, and a `*.pw.ts` file with `// @type agent` deploys as an agent test. `test run --local` and `job run --local` refuse them (agent tests run in the cloud). `agent_run_failed` joins the default-on warnings. `skills authoring` covers `@supercheck/agent-test`.
- Heartbeat monitors: `monitor create --type heartbeat --every <dur> [--grace <dur>]` (durations like `5m`, `1h`, `1d`) prints the ping URL once in table output (never in `--json`; see Changed); `monitor update` takes `--every` and `--grace`; `monitor heartbeat-url <id> [--rotate]` reveals or replaces the URL; `heartbeat ping <url> [--start|--fail]` sends a ping with no login, retries 429, 503 and network errors up to 3 times (honouring `Retry-After`, within about 60 s), accepts apps served under a sub-path, and exits 0 on 2xx. `monitor list` shows the heartbeat state (including `late`), interval with grace, and last ping.
- Monitors-as-code: `type: 'heartbeat'`, `config.heartbeat.graceMinutes` and `alertConfig.warnings` (for example `{ heartbeat_late: true }`). Deploy prints a new heartbeat's ping URL once; pull never writes the URL or runtime state, and diff ignores them. Heartbeat tokens (`hb_…`) are masked in all other CLI output.
- `maintenance list|get|create|end|extend|cancel|delete`: schedule maintenance windows from scripts, for example before a deploy.
- `incident create` (alias `declare`): declare an incident with `--title`, `--severity`, `--summary`, `--service` (UUID or name), `--affected-service`, `--monitor`, `--commander` and an optional status page post (`--status-page`, `--component`, `--impact`, `--message`, `--notify`).
- `job run --wait [--timeout <seconds>]` waits for a cloud run: exit 0 when it passes, 1 when it fails, 5 on timeout. `--wait` with `--local` exits 3.
- `skills ship`: a guide for coding agents to run a job after every deploy and stop on failure.
- `monitor create --preset ai-endpoint` with `--model`, `--secret`, `--key-header`, `--prompt`, `--expect`, `--max-tokens` and `--first-token-timeout`.
- `pull` keeps monitor `auth` that only names a project secret, so it deploys back unchanged; pull and diff drop the worker-owned `aiEndpointState`.
- `notification create --type pagerduty` creates a PagerDuty Events API v2 channel (a webhook with the `pagerduty` preset). The routing key comes from `PAGERDUTY_ROUTING_KEY` or `--routing-key-stdin`, is never an argument, and is masked in output unless `--show-secrets`. `notification update --type pagerduty` rotates it, `notification list` shows a Preset column, and `deploy` fills the template of a PagerDuty provider it creates from `PAGERDUTY_ROUTING_KEY` (an update keeps the saved key).
- `pull` no longer writes a webhook body template that holds a credential (a PagerDuty routing key) into `supercheck.config.ts`; it says which providers were left out, and `deploy` keeps the saved template. Output redaction masks credential values inside a body template by field name.
- `monitor update` takes the AI endpoint options of `monitor create` (`--model`, `--secret`, `--key-header`, `--prompt`, `--expect`, `--max-tokens`, `--first-token-timeout`, `--warn-first-token-ms`, `--warn-tokens`) and the MCP monitor options (`--secret`, `--header`, `--protocol`, `--require-tool`, `--call-tool`, `--call-args`, `--expect`, `--slow-ms`). Only the options you pass change; an option that does not fit the monitor is refused.
- `skills safety` explains `ORG_PENDING_DELETION` and that organization and project deletion need a browser session.

### Changed

- `logout` now asks the server to revoke the stored key before removing it locally. `--keep-key` keeps the old local-only behaviour. Logout still succeeds offline or when revocation fails, and warns that the key may still be valid, naming where to revoke it.
- `ci init --github` caches `supercheck.state.json` in the workflow, and `SUPERCHECK_URL` is only needed for self-hosted instances.
- Resource IDs are URL-encoded in API paths, `test execute` and `run get` show the right test count for single-test runs, and `pull` adds its backup pattern to an existing `.gitignore`.
- **`test create --json` prints the test itself, and `test update --json` returns its script as plain text.** It is the created object with `script` as plain text, like other create commands, instead of a `success`/`test` envelope; scripts that read `.test.id` should read `.id`. Table output is unchanged.
- **Breaking for scripts:** `monitor create --type heartbeat` and `deploy` no longer put a new heartbeat's ping URL in `--json` or `--quiet` output, which often lands in CI logs, so `heartbeat.pingUrl` and `results[].pingUrl` are gone (a deploy result has `pingUrlHidden: true` instead). They say on stderr how to show it: `supercheck monitor heartbeat-url <id>`. Table output still prints it once.
- **`run cancel` exits 4 when the run may still be executing.** If the server could not send the stop signal (it answers `signalSent: false`), the command prints the response and exits with code 4 so scripts retry.
- A `402` from the server (for example `incident create` or `maintenance create` on an organization with no plan or trial) now shows the server's own message instead of the generic request failure.

### Fixed

- `notification test --type … --payload` prints its result with `--json`.
- `pull` writes a `// @type` line for API, database, custom and agent tests, and `deploy` and `diff` read it. Before, these tests came back as browser tests on the next deploy.
- `npx` works on Windows, and a blank `SUPERCHECK_URL` is ignored instead of breaking the CLI.
- A rejected `SUPERCHECK_TOKEN` no longer suggests browser login.
- `pull` no longer writes a config that every later `pull` and `deploy` rejects when the project has a tag named before the 3-character rule (for example `ai`). Existing tags keep their names; new tags still need 3 to 20 characters.
- `pull` now warns, naming the test, when it skips a test that has no script, instead of only counting it as skipped.
- `diff --delete` and `deploy --delete` no longer plan to delete a remote test that has no script. `pull` skips such a test (it counts it as skipped, but does not list it under `skippedResources`), so it is never in the config; `--delete` now keeps it with a warning.
- **`pull` never writes a resource this CLI cannot read back.** A monitor (or job, notification provider, requirement or status page) whose type, alert severity, status or priority this CLI version does not know is skipped with a warning naming it, and `pull --json` lists it under `skippedResources` with the rejected `field` and `value`, so `diff` and `deploy` still load the written config. The skipped resource is left untouched remotely, and `diff --delete` and `deploy --delete` keep it too instead of planning to delete it.
- `link` and `discover` look for `supercheck.config.ts`, then `.js`, then `.mjs`, the same order as the config loader. Before, `link` checked `.mjs` before `.js`, so a project with both files could be linked to a file the CLI then ignored.
- **`deploy` failures say what the server rejected.** A rejected create or update now shows the server's validation message after the status code (for example `config.url must be https`), instead of only `API request failed: POST /api/monitors → 400`.
- **`deploy --verify` reports in table output.** It prints one line per test (`✓ verified`, `✗ failed` or `– skipped` with the reason) instead of nothing; `--json` output is unchanged.
- **`deploy` shows readable field errors.** Field errors read `field: message; field2: message`, cut at a whole item instead of mid-text.
- **`diff` and `deploy` no longer report a synthetic monitor as changed when it is not.** The server adds the test's title to the monitor config; it is now ignored when the config does not set it.
- **`link` and `onboard` show names.** They print the organization and project name (falling back to the id) instead of the slug, and `onboard --json` `context.organization` and `context.project` now hold only `id` and `name`.
- **The `Target:` line shows names.** `deploy`, `diff` and `destroy` print `organization <name> · project <name>` (falling back to the id) instead of the random organization slug, which matched neither the config nor `whoami`.
- `diff` and `deploy` no longer report a notification channel that uses a preset (for example PagerDuty) as changed because the server filled in the vendor's default body template that the config does not set.
- `monitor create` refuses an empty `--name` and a `--timeout` longer than the check interval before sending anything, instead of failing on the server's 400.
- A job's `alertConfig` no longer accepts `alertOnRecovery`, which the server ignores; `pull` does not write it and `deploy` shows no diff for a job that has it stored.

## [0.5.0] - 2026-11-05

This release adds project, analytics, variable, token and run commands, and makes `deploy` safer and quieter.

### Upgrade notes

- **Config arrays.** `monitors` and `statusPages` must be inline arrays, and a job `status` is rejected. Glob strings and job status were previously ignored, so `deploy --delete` could plan to delete every remote monitor and status page. Remove them from your config.
- **Resource ids.** `id` values in config and `supercheck.state.json` must be UUIDs. Ids issued by the server already are.
- **Plain HTTP.** The CLI no longer sends your API token over plain `http://`, except to `localhost` or `127.0.0.1`. An empty `SUPERCHECK_URL` is treated as unset.

### Added

- `project list` and `project members [projectId]`.
- `analytics playwright|k6`, `dashboard` and `run delete <id>`.
- `var upload` and `var download` for file variables.
- `token list|create|enable|disable|revoke` for CLI tokens.
- A requirement's `priority` can be cleared with `priority: ""`. This needs Supercheck 1.5.0 or later.

### Changed

- `test tag add` and `test tag remove` change one tag at a time, so concurrent tag changes are no longer lost. Older servers fall back to replacing the whole set.
- `update` commands exit with code 3 when no field to update is given.
- `deploy --verify` names the failed verification runs in its error message.
- `supercheck schema config` describes constraints in the new validation library's format, for example `{"check":"min_length","minimum":1}`.

### Fixed

- `schema config` no longer hangs when printed as a table.
- A job test reference that doesn't resolve (for example a glob) is rejected when `deploy` plans, not part-way through.
- `destroy` removes tests, monitors, requirements and jobs before their tags, so a tag in use no longer stops it.
- `validate` rejects more than 10 monitor tags and names over 255 characters, which the server would reject.
- `notification list` shows the Enabled column correctly.
- `var set` checks the variable key format before sending it.
- `login --reauth` always starts a new sign-in, and `login` never polls faster than the server allows.
- A 401 now tells you to run `supercheck login --reauth`.
- An unchanged job or monitor alert config no longer shows as an update on every `deploy` and `diff`.
- `pull` no longer writes monitor settings the server rejects, and `pull` and `validate` warn about a job schedule that is not five cron fields.
- `deploy` removes a status page draft it just created when a later step fails, and never deletes a page that existed before the run.
- `deploy` rejects a test or monitor with more than 10 tags before writing anything.
- `deploy`, `diff` and `destroy` treat a resource that is already gone after a retry as deleted.
- Piping output into a command that closes early, such as `| head`, no longer crashes the CLI.

### Security

- Updated `zod` to 4.6.7 (GHSA-mrhx-c7xc-m3w5).

## [0.4.0] - 2026-10-26

Requirements, status pages, test priority and tags now work from the terminal and as code. Requirements, status page writes and monitor tags need Supercheck 1.4.0 or later; on an older server the CLI stops with an upgrade hint before it writes anything.

### Added

- **Browser sign-in.** `supercheck login` opens the browser, you approve a short code and choose the project; there is no token to copy. `login --json` returns the URL and code at once and finishes on the next call (`--wait` blocks, `--no-browser` suits headless machines, `--reauth` switches accounts). Needs a server with browser login enabled (`DEVICE_AUTH_ENABLED=true`, migration `0032`); otherwise the CLI explains how to use `login --token`. Token login and `SUPERCHECK_TOKEN` are unchanged.
- **Guided setup.** `onboard` (read-only status and the next step), `discover` (repository facts without running anything), `link` (point `supercheck.config.ts` at the project you are logged in to), `plan` (subscription state), `ci init --github` and `agent install --target claude|cursor|codex|opencode|generic`.
- **Agent guides.** `supercheck skills onboarding|authoring|ci|safety`, bundled in the package so they work offline.
- **`deploy --verify`.** After a successful deploy, runs each created or updated browser test once in the cloud and waits for the result (at most 5 tests; performance tests never run implicitly).
- **Requirements.** `requirement list|get|create|update|delete|link|unlink|coverage|export` (alias `requirements`), and `requirements[]` in `supercheck.config.ts` with `pull`, `diff`, `deploy` and `destroy`. Omitted `tags` or `tests` leave the remote value alone and `[]` clears it; `""` clears `description`, `externalId` or `externalUrl`. Tag names compare case-insensitively, and tags that do not exist yet are created by the server. Remote requirements are compared, and pruned by `deploy --delete`, only when the config has a `requirements` key, so dashboard requirements are never pruned by a config that does not manage them.
- **Status pages as code.** Settings (headline, description, support contact, language, timezone, custom domain, status), branding (12 `#RRGGBB` colors), notifications and components with monitor references. `subdomain` is read-only (pulled, never sent). When a page declares `components`, remote components missing from the list are removed only with `deploy --delete`; omitting `components` leaves them all alone.
- **Test priority and tags.** `test create|update|list --priority`, `test tag add|remove <id> <tags...>`, and `@priority` / `@tags` annotations that `pull` writes into test files and `deploy` applies (`@priority` accepts any letter case). Monitors take `tags` in config, deployed and pulled. Test and monitor tags must exist or be declared under `tags`.
- `job update <id> --tests <ids...>` replaces the tests in an existing job, with `--dry-run` support.
- `doctor --strict` exits non-zero unless dependencies, config and verified credentials are all in place. `incident list --status open` lists every unresolved incident.
- `diff --json` includes `hasChanges` and a `summary`.

### Changed

- **Behavior change:** `SUPERCHECK_TOKEN`, `SUPERCHECK_URL`, `SUPERCHECK_TRIGGER_KEY`, proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, ...) and TLS settings (`NODE_TLS_REJECT_UNAUTHORIZED`, ...) are no longer read from a project's `.env` file, so a cloned repository cannot choose your credential, where it is sent, or how the connection is protected. Export them in your shell or CI secret store, or run `supercheck login`. A config that reads `process.env.SUPERCHECK_URL` needs it exported rather than kept in `.env`.
- **Behavior change:** status page `notifications` flags have no defaults; an omitted flag leaves the remote value unchanged instead of resetting it.
- **Validation change:** `tags` on jobs (never applied) now fails validation.
- `test create --file` and `test update --file` strip the local `@title`, `@priority` and `@tags` annotations before sending the script, as `deploy` does.
- `deploy` checks before its first write that every referenced test and monitor exists in the project (and, with `--delete`, is not about to be deleted), that status page fields are within the server's limits, and that a new published page declares a component, so these mistakes no longer leave a half-created page.
- `doctor` reads `supercheck.config.ts` as text instead of running it, verifies credentials against the API, and reports a config that targets another API instead of a rejected token. `--fix` still runs `npx playwright install`, so use it only in repositories you trust.
- `logout` says that it removes the key from this machine only; revoke the key under CLI Tokens to invalidate it.
- JSON errors consistently include `code`, `retryable` and `nextActions`. A 401 exits with the authentication code on every command, and a 409 maps to `CONFLICT`. Missing local script files use configuration exit code 3; missing variables use API exit code 4 and `NOT_FOUND`. `whoami` with an expired or revoked key returns `TOKEN_INVALID`.
- `requirement export --json` without `--output` prints `{ "format": "csv", "content": "..." }` instead of raw CSV. `export` never overwrites a file without `--force`, never writes through a symbolic link, and leaves the file readable only by you.
- `login --wait` keeps waiting through a dropped connection or slow response once the code is shown. Requests allow 30 seconds, adjustable with `SUPERCHECK_REQUEST_TIMEOUT_MS` (5000 to 120000).
- Read commands enforce the configured organization and project. Script validation keeps the configured API target without requiring a matching project.

### Fixed

- `pull` stops without writing when the config declares `requirements` but the server has no requirements API, instead of rewriting the config without them. It writes `@tags` for every test (the tags were dropped when the script was fetched separately), refuses symlinked config destinations and writes outside the project, masks monitor URL and request credentials by default, and refuses to deploy masked credentials. Use `--show-secrets` only when those credentials must be exported.
- An empty string in a status page or requirement field no longer shows as a change on every `diff`.
- Job updates reject missing or invalid test IDs before writing, including when `--tests` consumes `--dry-run`. Cron expressions, monitor URLs, resource IDs and pagination are validated, and `--envelope` requires `--json`.
- `run get` and `run list` return the application report URL instead of the internal storage host.
- Plain `login` resumes an approved `--reauth` grant.
- Deployment locks are published only after their owner information is written, so an interrupted lock creation cannot leave an empty lock that blocks later deploys.

## [0.3.2] - 2026-10-18

0.3.1 was not published; its changes ship in 0.3.2.

### Added

- **Agent workflows.** Offline `skills`, `schema config` and `capabilities` commands; account-free local test and job execution; cloud test execution; and waiting on existing runs. JSON plans and results, confirmation handling, project-target checks and deployment state tracking with generated resource IDs are improved.
- **`init` prefills the project.** `init` fills in the authenticated organization and project IDs, with environment overrides and a warning if the context is unavailable. `--skip-install` records the required dev dependencies and tells you to install them; Playwright browsers still need `npx playwright install chromium`.

### Changed

- **License.** The CLI is now Apache-2.0, with `LICENSE` and `NOTICE` included in the npm package. Earlier published versions keep their original license terms. The app and worker, including Private Agent mode, remain AGPL-3.0-only.
- Releases are published from GitHub Actions with npm trusted publishing (OIDC).

### Fixed

- k6 detection works when identical script content is parsed repeatedly, including duplicate scripts in one command. Syntax diagnostics for invalid k6 scripts are kept, and duplicated request-size error text is removed.
- k6 runtime imports are parsed during deploy, test and job preflight checks, including same-line and multiline imports, while comments and type-only imports are ignored.
- `sre triage` no longer times out early, rate limits fail fast, interrupted streams exit non-zero, and `incident resolve` requires `--force` in non-interactive sessions.
- Discord, Teams and generic webhook credentials are redacted. Individual pull errors are kept in human output, diagnostics stay usable with an invalid project config, stale resource-name aliases are retired, and resumable run IDs survive wait timeouts. Offline config commands require an existing file, while offline file-based test execution works without one.
- Monitor URLs and non-credential headers stay visible in output while credentials are masked (provider and untyped configs fail closed). Syncing stops when the config's `api.baseUrl` differs from the active API origin, and the target is printed before prompts. Waiting continues through transient poll errors so a started run is not abandoned. Deploy locks left by a dead process are recovered. The tail of large local runner output is captured and large JSON reports are parsed. Missing `.gitignore` entries for traces and backups are added to existing projects.

### Security

- `pull` accepts only UUID test IDs, keeps every write inside the project (including through symlinks), aborts if the server answers for a different test, and writes server test titles as a single comment line. Generated config treats server strings as literals, never as `process.env` reads; secret variables link to environment variables only for ordinary names, and deploy never sends an empty secret value. Read-only commands skip the extra project-context request but still verify the declared API origin, which is now compared before `SUPERCHECK_URL` is applied.

### Server compatibility

- k6 validation on the server rejects scripts with no default export or `scenarios` entry point, while dynamic scenario options still pass. This takes effect once your Supercheck instance is upgraded.

## [0.3.0] - 2026-10-07

- **Investigation status.** `sre status <runId>` shows the lifecycle of an investigation in the current project.
- **Clearer output.** `--wide` and `--no-color`, readable detail tables, labeled investigation narratives and elapsed progress.
- **Safer configuration sync.** `deploy` and `diff` keep remote resources that are absent from the local configuration; use `--delete` to remove them.
- **Pull previews.** Resource counts and affected files, notes on preserved local-only tests and skipped file variables, and disclosure of dependency installation before confirmation. Overwrite confirmation defaults to no; `--force` supports unattended pulls.
- **Automation output.** JSON and quiet output are consistent, including authentication results and errors. Cleanup and exit handling for interrupted streams are improved.
- **Reliability.** Fixes terminal hangs, duplicated progress, truncated IDs, color escapes, and unclear validation, login and network errors.

**Server compatibility:** matching app and worker updates improve secret-safe Playwright console streaming and notification-name consistency, and keep k6 threshold results when HTML export is unavailable.

## [0.2.1] - 2026-10-06

- Incident and AI SRE commands accept incident numbers as well as UUIDs.
- Login keeps the correct API URL and supports read-only authentication.
- Failed executions and interrupted streams return failing exit codes, and streaming output in JSON mode is newline-delimited JSON.
- Synthetic and port-check monitors can be created, with input validation.
- Monitoring-only health checks, and clearer local-job and credential-storage guidance.

**Compatibility:** older servers resolve incident numbers among their newest 500 incidents; updated servers support exact lookup. Updating the CLI does not update app or worker deployments.

## [0.2.0] - 2026-09-11

- AI SRE incident, service and investigation commands.
- Improved test-source uploads and drift detection for notification configuration.

## [0.1.3] - 2026-06-26

- Notification secrets are preserved during configuration `pull`, `diff` and `deploy`.

## [0.1.2] - 2026-03-21

- First tracked release of `@supercheck/cli`.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/cli-v0.6.0...HEAD

[0.6.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.5.0...cli-v0.6.0
[0.5.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.4.0...cli-v0.5.0
[0.4.0]: https://github.com/supercheck-io/supercheck/compare/cli-v0.3.2...cli-v0.4.0
[0.3.2]: https://github.com/supercheck-io/supercheck/compare/cli-v0.2.1...cli-v0.3.2
[0.2.1]: https://github.com/supercheck-io/supercheck/releases/tag/cli-v0.2.1
