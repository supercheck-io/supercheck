# Supercheck E2E coverage contract

What the browser suite covers, and the rules a test must follow to count as coverage. A capability is covered only when its current implementation has deterministic assertions, isolated data, strict cleanup, the required identities and an environment that can run it. Test counts are not evidence.

## Rules

- **API assertions** prove authentication, authorization, validation, tenant scope, response contracts and persistence.
- **UI assertions** prove what a user sees. Prefer: seed through the API, act in the UI, assert persistence through the API, clean up.
- **Never count as coverage:** an arbitrary first record, a broad status range, a URL-only assertion, a conditional pass, a swallowed error or a dynamic skip.
- **Identities:** session, lockout, invitation and role tests use dedicated accounts. Missing required credentials fail the run.
- **Dependencies:** only what the deployed application already has. Mailbox delivery and third-party webhooks and connectors stay outside this suite.
- **Artifacts:** failures keep screenshots. Video and traces are off (traces would capture credentials).
- **Flakes:** retries are off, so a flake fails the run.
- **Revision:** with `E2E_EXPECTED_BUILD_SHA` set, the suite asserts that `/api/health` reports that exact commit.

Some tests need a worker, a stub server or the super admin account and skip without them. With `E2E_FAIL_ON_PRIORITY_SKIPS=true`, a skipped `@critical` or `@high` test fails the run unless it carries an `env-gated` annotation. Those, for example CLI device login when it is switched off, are listed as warnings.

## Where it runs

| Workflow | When | What |
| --- | --- | --- |
| `pr-validation.yml` | PRs that change `app/e2e/**` | Type check and test discovery only |
| `compose-e2e.yml` | PRs that change `app/**`, `worker/**` or `deploy/docker/**` | `@critical` tests against a self-hosted stack built from the PR, with a worker |
| `compose-e2e.yml` | Release builds, before `latest` moves | Full suite on the published app image, without `@execution` (no worker) |
| `e2e-full.yml` | By hand, after a staging deploy | Full Chromium suite with every required identity |

For `e2e-full.yml`, `target=staging` needs `expected_build_sha` and publishes only a pass/fail summary. `target=custom` needs `base_url`, may omit the SHA, and uploads the report. Never use `pull_request_target` to run untrusted PR code with secrets.

## Coverage

| Capability | API evidence | UI evidence | Not covered |
| --- | --- | --- | --- |
| Sign-in, sign-out, cookies | Auth and enumeration contracts | Valid, invalid, form and navigation flows | Lockout thresholds (unit tests) |
| Password reset | Invalid and expired tokens, enumeration | Request and validation | Delivered email |
| Invitations | Validation, public and auth contracts | Unknown invitation page | Issue, accept and cancel: each invitation sends a real email |
| Sessions | Session contracts | Other sessions end, sign out everywhere | |
| Six roles | Exact 401 and 403, project scope | Role-specific controls and routes | |
| Tests, jobs, monitors | CRUD, validation, trigger, run, cancel, CI trigger key | Named rows, types and detail state, job wizard, saved test to daily job | |
| Organizations and projects | Create, update, soft delete, roles | Org admin list and edit | |
| Playwright and k6 runs, locations | Status, cancel, isolation, secret masked in k6 output | Run visibility and metadata | Secret masked in the Playwright report (unit tests) |
| Requirements | CRUD, auth, coverage metadata | Create, edit, reload, delete | |
| Command Center and playground | Dashboard totals and a saved test | Top line, what is watched, signed-out visitor, editor, templates, errors, write, run, save and reopen | |
| Notification channels | CRUD, redaction, validation, SSRF, auth | Channel persistence | External delivery |
| Status pages | Page contracts, RSS, iCal | Page, component, incident and publish lifecycles, signed-out visitor | Subscriber delivery (needs a mailbox) |
| CLI tokens, variables, secrets | One-time token, scope, redaction | Settings persistence | |
| Recorder | One-time credential and revocation | Missing-extension guidance | The extension itself |
| Billing, admin, audit | Role and settings contracts | Owner and admin pages | Polar checkout |
| Spending caps | Admin gets 403 on every cap field | Controls disabled for admin, enabled for owner | Saving a cap |
| On-call | Name and cover-range validation, viewer refused | Schedule create, rename, delete; cover add and remove; policy create and edit; schedule in use; viewer controls; 390 px | Incident pages, test pages and phone calls (they reach people); shift notice delivery (the policy test can queue one to the owner account); plan limits |
| AI SRE services and topology | Project scope and lifecycle | Create, edit, archive, dependencies, map | |
| AI SRE incidents, brief, investigation | Manual incident and stored run state | Incident, brief and run persistence | Alert promotion (it emails project admins); report feedback controls (component tests) |
| Copilot | Auth, origin and scope validation | Prompts, history, stop, mobile, input limits | |
| Connectors | Catalog, setup, authorization | Implemented catalog | Live external queries |
| Private Agent | Registration, replay, heartbeat, revocation | Register, status, rotate, disable | A real agent |
| Diagnostic recipes | Setup contracts | Create, reject, disable | |
| AI endpoint details, agent results | Monitor and run contracts | Details and results popovers | Checked values need `E2E_AGENT_STUB_URL` |
| Check result filters | `status=failed` accepted, unknown status 400 | Failures only switch | Filter SQL and paging (unit tests) |
| Info popovers | None | Open from the incidents list and alert settings, close with Escape | |

Do not call this coverage complete while the last column has entries, or while a row lacks a run on the exact revision.
