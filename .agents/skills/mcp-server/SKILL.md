---
name: supercheck-mcp-server
description: Work on the Supercheck MCP server and its OAuth authorization flow, such as adding or changing an MCP tool, MCP client connections and project scoping, rate and body limits, origin checks, redaction of tool output, or the MCP docs.
---

# Supercheck MCP server

The app exposes a Model Context Protocol endpoint for AI clients: read tools under `mcp:read`, plus optional incident write tools (`mcp:incidents:write`) and AI SRE tools (`mcp:sre`). It is off unless `MCP_SERVER_ENABLED=true` (`app/src/lib/mcp/config.ts`).

```mermaid
flowchart LR
  CLIENT[MCP client] --> ROUTE["/api/mcp route"]
  ROUTE --> ORIGIN[Origin check]
  ORIGIN --> TOKEN[OAuth access token verified]
  TOKEN --> BODY[Bounded body read]
  BODY --> LIMIT[Admission keyed on token claims]
  LIMIT --> CTX[Call context: org, project, role]
  CTX --> RBAC[Role check: assertCan / assertCanView]
  RBAC --> SCOPE[Scope check, else scope_required]
  SCOPE --> QUERY[Org- and project-scoped query]
  QUERY --> REDACT[safeText / safeTarget]
```

## Start here

| File | Why |
|---|---|
| `app/src/app/api/mcp/route.ts` | Transport, `hasTrustedRequestOrigin`, admission, body read |
| `app/src/lib/mcp/tools.ts` | Tool registry (`registerMcpTools`) and the tool helper every tool goes through |
| `app/src/lib/mcp/sre-tools.ts` | Optional-scope tools; always listed, each call checks live RBAC, then the scope (`scope_required`) |
| `app/src/lib/mcp/context.ts` | `resolveMcpCallContext` from token claims, `assertCanView` |
| `app/src/lib/mcp/call-limits.ts` | Per-client and per-user message rates, batch and concurrency caps, `readMcpBody` |
| `app/src/lib/mcp/redact.ts`, `http-policy.ts`, `auth-plugins.ts` | Output redaction, OAuth endpoint deny list, OAuth plugin setup |

User docs: `docs/content/docs/mcp/` (`tools.mdx`, `security.mdx`, `connect.mdx`).

## Tool rules

- Tool annotations (connector directories reject tools whose hints don't match their behaviour):
  - Read tools use the shared ones (`readOnlyHint: true`, `destructiveHint: false`).
  - Every write tool's gate sets `destructive: true`. OpenAI plugin guideline 6.3 treats overwrites, status changes, cancellation, deletion, messages that cannot be unsent and indirect side effects (a maintenance window mutes alerts) as destructive, even when they can be undone. Only a purely additive write with no side effect may leave it false.
  - Set `openWorld: true` if it can reach anyone or anything outside Supercheck (notifications, live connectors).
- A new write or billable tool goes under an optional scope (granted only when both the stored consent and the token carry it), checks its RBAC action per call, and reuses the REST route's rate limits and gates. Add it to its permission's `tools` in `MCP_PERMISSIONS` (`config.ts`), which the consent screen lists; `tools.spec.ts` fails if the registry and that list drift.
- Optional-scope tools are registered on every connection, so agents can see them. `gatedTool` checks the role, then the scope, before `run()`: a missing scope answers `scope_required` with `requiredScope` and `howToEnable`, so the tool does not run or spend AI credit; the denied call is still audited as a failed `mcp_tool_call`.
- Register every tool through the `tool(...)` helper in `tools.ts` with an RBAC resource; it runs `assertCanView`, maps errors to `forbidden`/`not_found`/`internal_error`, and writes an `mcp_tool_call` audit event with ids and timing only (never arguments or results).
- Scope every query with the call's `organizationId` and `projectId` (the `scope()` helper). A connection is bound to one project. Tables without an organization column (`runs`, `project_variables`) are scoped through the owning project (`exists` on `projects`), and child rows (job tests, requirement links, component monitors) through a project-scoped parent.
- Validate arguments with Zod: ids are UUIDs, lists use the shared `page` shape (`limit` capped at `MAX_LIMIT`, cursor is the last id).
- Never return scripts, secrets, variable values (`list_variables` returns variable metadata without values: id, key, type, isSecret, description, updatedAt), headers, auth or request bodies (`get_monitor` uses an allow-list of scalar settings), notification channels or trigger keys, status page subscribers, investigation prompts, agent state, evidence or cost, or raw response bodies. Pass user-controlled text through `safeText` (bounded, redacted) and monitor targets through `safeTarget` (no credentials or query strings).
- Tools returning stored data end their description with the `UNTRUSTED` suffix (the static `prepare_local_authoring` hint is the exception; the write and SRE tools carry it too, via `UNTRUSTED` in `config.ts`): returned text comes from test output or incidents and is prompt-injection input for the client.
- Billable AI SRE tools (`mcp:sre`: triage, investigate, evidence brief) run the same gates as the REST routes and return `accepted` at once (triage and brief first refuse with `conflict` when a run of that kind is active and not stale, as `investigate_incident` does; `startGate`); the run continues in `after()` and the client polls `list_investigations` / `get_investigation`. Copilot chat is not exposed (streaming).
- Return `ok(...)`/`fail(code, message)`: structured content plus a JSON text copy; errors are stable codes, not stack traces.

## Transport and auth rules

- Request order in `route.ts`: `POST` checks the origin (`hasTrustedRequestOrigin`), then `requireMcpAuth` verifies the token; inside `handle`, a Content-Length precheck, admission (`admitMcpCall`, keyed on the verified `sub`/`azp` claims: rate and concurrency, with the one-message charge taken up front), then the bounded body read (`readMcpBody`, `MAX_BODY_BYTES` and a `MCP_BODY_READ_TIMEOUT_MS` deadline answered with 408; a batch is charged for its extra messages after parsing), then per-call context resolution. Admission cannot move ahead of token verification. Every new code path must stay behind the same checks, and the permit must be released on every exit.
- Consent: `mcp:read` is always required (rejected at `/oauth2/authorize` with `invalid_scope`, re-checked in the consent route, which never records a read-less row). The screen shows one box per permission. The consent route requires `scopes`, which must include `mcp:read` and be a subset of the signed request (a zod enum over `MCP_SCOPES`), keeps `offline_access` when the signed request carries it (the authorize hook always adds it, so every connection gets a refresh token), and always passes `scope` to Better Auth's consent endpoint: without it Better Auth grants every scope the request offered. Better Auth replaces the consent row with the ticked set, so unticking downgrades live tokens through the consent ∩ token check in `context.ts`. A new connection preselects read only; a reconnect preselects the project's current grant (`grantedScopesByProject`).
- Auth refusals: a rejected token gets `error="invalid_token"` and `error.data.code: invalid_token`; an empty batch is `-32600`; non-POST methods are 405 with `Allow: POST`. `OPTIONS /api/mcp` answers 204 with `Allow: POST, OPTIONS` (an explicit handler, because Next would otherwise list every exported method).
- Every authorization request offers the optional scopes: `mcpAuthorizeRequiresResource` adds them (an omitted scope is seeded as `mcp:read` and then widened like any other, and `offline_access` is always added because ChatGPT never asks for it), except on the in-process re-run of authorize during approval. Better Auth stores every dynamic or CIMD client with the full allowed scope set, whatever `clientRegistrationDefaultScopes` says; `scripts/check-mcp-oauth.ts` pins the flow end to end.
- CIMD clients: `preferPublicClientAuthentication` (`auth-plugins.ts`) stores a metadata document as a public client (`none`, keys dropped) when its `token_endpoint_auth_methods_supported` lists `none` and its method is `private_key_jwt` or unset. ChatGPT's document prefers `private_key_jwt` but sends no assertion, because this server advertises only `none`.
- Each tool sets `_meta.securitySchemes` (`oauth2` with `mcp:read`, plus the gate scope on write tools); ChatGPT reads it to decide when to show its sign-in UI.
- Tokens come from the Better Auth OAuth provider; OAuth HTTP endpoints outside the supported flow are denied (`isOAuthEndpointDenied`) and pruned from discovery metadata.
- `resolveMcpCallContext` re-checks the user on every call: banned or inactive owners are rejected (`isCredentialOwnerActive`), not only at connect time.

## On-call

- On-call tools are `get_on_call` and `get_incident_paging` (read tools in `app/src/lib/mcp/tools.ts`) and `escalate_incident`, `pass_incident_page` and `add_on_call_cover` (incident-write tools in `app/src/lib/mcp/sre-tools.ts`, `mcp:incidents:write`, destructive and `openWorld` because they page real people). `get_on_call` returns the organization's shared schedules with `usedBy` projects, the project's escalation policies and severities, and people with `inProject`.
- Schedules belong to the organization (`on_call_schedules` has no project) and every project can use one; `app/src/lib/on-call/schedule-use.ts` finds the projects whose escalation policies page a schedule. `organization.on_call_page_severities` is the default and `notification_policies.page_severities` null means the default. Schedule writes and default severities go through `canManageSchedules` in `app/src/lib/on-call/manage.ts` (organization owners and admins); project admins manage policies and their project's severities, and editors and above add or remove cover on schedules their project uses. The tools call `app/src/lib/on-call/manage.ts`; the engine is `app/src/lib/on-call/engine.ts` (`page-send.ts`, `rotation.ts`), schema `app/src/db/schema/on-call.ts`, routes `/api/on-call/*` and `/api/sre/incidents/[id]/paging`.
- The escalation engine (`engine.ts`, 15 s tick, Postgres only) writes one `on_call_deliveries` row per page. A service or project with no escalation policy opens no run, so existing notification behavior stays.

## Verify

- Each tool: happy path, cross-org and cross-project denial, wrong role, malformed id, pagination edge, redaction of secrets and URLs in output.
- Route: forged origin, oversized body, rate and concurrency limits, disabled flag returns no endpoint.
- DB-backed specs (`*.db.spec.ts`) run only with `npm run test:db`.
- Update `docs/content/docs/mcp/tools.mdx` when the tool surface changes.
