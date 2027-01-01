import { getMaintenanceWindow, listMaintenanceWindows } from "@/lib/maintenance/windows";
import { incidentPaging, listOnCallPeople, listPolicies, listSchedules } from "@/lib/on-call/manage";
import { WEBHOOK_PRESET_IDS } from "@/lib/notification-providers/webhook-presets";
import { liveJob, liveMonitor, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { RUN_STATUS_FILTERS, runCancelledSql, runStatusCondition } from "@/lib/run-status-filter";
import { and, asc, desc, eq, exists, gte, ilike, inArray, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  jobs,
  jobTests,
  monitorResults,
  monitors,
  notificationProviders,
  projectVariables,
  projects,
  requirementCoverageSnapshots,
  requirementTags,
  requirements,
  runs,
  sreIncidents,
  sreInvestigationRecommendations,
  sreInvestigationRuns,
  sreServiceDependencies,
  sreServiceOwners,
  sreServices,
  statusPageComponentMonitors,
  statusPageComponents,
  incidents as statusPageIncidents,
  reports,
  statusPages,
  tags,
  testRequirements,
  tests,
} from "@/db/schema";
import { db } from "@/utils/db";
import { MONITOR_STATUS_VALUES } from "@/db/schema/types";
import { TEST_PRIORITIES } from "@/lib/validations/common";
import { logAuditEvent } from "@/lib/audit-logger";
import { assertCan, assertCanView, MCP_ORG_PENDING_REASON, McpAccessDeniedError, McpScopeRequiredError, type McpCallContext } from "./context";
import { getMcpResourceUrl, MCP_HOW_TO_ENABLE, MCP_OPTIONAL_SCOPES, MCP_READ_SCOPE, UNTRUSTED } from "./config";
import { MCP_OUTPUT_SCHEMAS } from "./output-schemas";
import { assertNoNul, McpToolFailure, registerSreTools, type ToolRegistrar } from "./sre-tools";
import { getServiceHealth } from "@/lib/sre/service-health";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { storedRootCause } from "@/lib/sre/evidence-brief-summary";
import { redactedJson, safeExternalUrl, safeJson, safeTarget, safeText } from "./redact";
import { listDeployments, DEPLOYMENT_LIST_LIMIT } from "@/lib/sre/deployments";
import { incidentsEnabled, jobIncidentsEnabled } from "@/lib/incident-settings";
import { getNotificationPolicy } from "@/lib/sre/notification-policy";
import { sanitizeAgentSummary } from "@/lib/agent-test/run-summary";
import { heartbeatSummary, monitorStatusForRead } from "@/lib/heartbeat/state";
import { newestIncidentTimelineEvents } from "@/lib/sre/incident-timeline-query";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { runHasReportSql } from "@/lib/run-report";
import { loadProviderHealth } from "@/lib/notification-providers/channel-health";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";

const MAX_LIMIT = 50;
const ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
// Write and SRE tools change state or start paid work: not read-only and not idempotent. A gate marks the destructive and open-world ones.
const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// Clients and connector directories show this label: list_tests -> "List tests".
const toolTitle = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " ");

const page = {
  limit: z.number().int().min(1).max(MAX_LIMIT).default(20),
  cursor: z.string().guid().optional().describe("id of the last item of the previous page"),
};
const idArg = z.string().guid();
const since = z.string().datetime({ offset: true }).optional().describe("ISO 8601 time; only items created at or after it");
const until = z.string().datetime({ offset: true }).optional().describe("ISO 8601 time; only items created before it");
const searchArg = (what: string) => z.string().trim().min(1).max(100).optional().describe(`case-insensitive ${what} match`);
const likePattern = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
const EVIDENCE_EVENT_TYPES = new Set(["ai_finding", "tool_call", "evidence_added", "recommendation_added", "verification_result"]);
// `open` is a filter, not a stored status: every incident that is not resolved.
const INCIDENT_STATUSES = ["open", "triggered", "investigating", "identified", "recommendations_ready", "user_applying_fix", "verifying", "resolved"] as const;
const TEST_TYPES = ["browser", "api", "database", "custom", "agent", "performance"] as const;
const COVERAGE_STATUSES = ["covered", "failing", "missing"] as const;
const MAX_CHILDREN = 100;
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

type Result = { structuredContent: Record<string, unknown>; content: { type: "text"; text: string }[] };
type ErrorResult = Result & { isError: true };

function ok(data: Record<string, unknown>): Result {
  return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ErrorResult {
  return { ...ok({ code, message, ...extra }), isError: true };
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/** Numeric columns arrive as strings; the agent gets numbers. */
function num(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// list_incidents is ordered by (updatedAt, id), so its cursor carries that position (not just an id): an edit between pages
// cannot move the cursor row and repeat or skip others. The timestamp is Postgres's own text, which round-trips to the microsecond.
const INCIDENT_CURSOR_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?)?$/;
const encodeIncidentCursor = (key: string, id: string) => Buffer.from(JSON.stringify([key, id])).toString("base64url");
function decodeIncidentCursor(raw: string): { key: string; id: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string" && INCIDENT_CURSOR_TIME.test(parsed[0]) && z.string().guid().safeParse(parsed[1]).success) {
      return { key: parsed[0], id: parsed[1].toLowerCase() };
    }
  } catch { /* fall through */ }
  throw new McpToolFailure("invalid", "The cursor is not valid. Use the nextCursor of a previous list_incidents call, or list again without a cursor.");
}

function paged<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1].id : null };
}

const statusPageDto = (p: { id: string; name: string; status: string; subdomain: string; address: string | null; customDomain: string | null; customDomainVerified: boolean | null; headline: string | null }) => ({
  id: p.id,
  name: safeText(p.name, 255),
  status: p.status,
  subdomain: p.subdomain,
  address: p.address,
  customDomain: p.customDomain,
  customDomainVerified: p.customDomainVerified === true,
  headline: safeText(p.headline, 255),
});

/** RFC 6750 insufficient_scope challenge, pointing at the protected-resource metadata the 401 challenge also names. */
function scopeChallenge(...scopes: string[]): string {
  const resource = new URL(getMcpResourceUrl());
  const metadata = `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`;
  return `Bearer resource_metadata="${metadata}", error="insufficient_scope", scope="${scopes.join(" ")}", error_description="Reconnect and allow the ${scopes[scopes.length - 1]} permission"`;
}

/** ChatGPT reads each tool's OAuth requirement from `_meta.securitySchemes` to decide when to show its sign-in UI. */
const securitySchemes = (...scopes: string[]) => ({ securitySchemes: [{ type: "oauth2", scopes }] });

/** Registers every tool. Optional-scope tools are listed for every connection and refuse with scope_required without the scope. Every query is scoped to the call's organization and project. */
export function registerMcpTools(server: McpServer, ctx: McpCallContext): void {
  const scope = (table: { organizationId: unknown; projectId: unknown }, extra: (SQL | undefined)[] = []) =>
    and(
      eq(table.organizationId as never, ctx.organizationId),
      eq(table.projectId as never, ctx.projectId),
      ...extra,
    );

  // Arguments are strict: a misspelled filter or field would otherwise be dropped and the call would look successful.
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    resource: Parameters<typeof assertCanView>[1],
    shape: S,
    run: (args: z.output<z.ZodObject<S>>) => Promise<Record<string, unknown>>,
  ) {
    server.registerTool(
      name,
      { title: toolTitle(name), description, inputSchema: z.strictObject(shape), outputSchema: MCP_OUTPUT_SCHEMAS[name], annotations: { ...ANNOTATIONS, title: toolTitle(name) }, _meta: securitySchemes(MCP_READ_SCOPE) },
      (async (args: z.output<z.ZodObject<S>>) => {
        const started = Date.now();
        let success = true;
        try {
          assertCanView(ctx, resource);
          assertNoNul(args);
          return ok(await run(args));
        } catch (error) {
          success = false;
          if (error instanceof McpAccessDeniedError) return fail("forbidden", "You cannot view this resource");
          if (error instanceof NotFoundError) return fail("not_found", error.message);
          if (error instanceof McpToolFailure) return fail(error.code, error.message);
          console.error("mcp tool failed", name, error);
          return fail("internal_error", "The request could not be completed");
        } finally {
          // Ids and timing only, never argument values or results.
          await logAuditEvent({
            userId: ctx.userId,
            organizationId: ctx.organizationId,
            action: "mcp_tool_call",
            resource: name,
            metadata: { clientId: ctx.clientId, projectId: ctx.projectId, durationMs: Date.now() - started },
            success,
          });
        }
      }) as never,
    );
  }

  // Tools that change state: always listed, so an agent can see they exist; the scope and role are checked on every
  // call, before anything runs, and a missing scope answers scope_required.
  const gatedTool: ToolRegistrar = (name, description, gate, shape, run) => {
    server.registerTool(
      name,
      { title: toolTitle(name), description: `${description} Needs the ${gate.scope} scope; without it the call returns scope_required.`, inputSchema: z.strictObject(shape), outputSchema: MCP_OUTPUT_SCHEMAS[name], annotations: { ...WRITE_ANNOTATIONS, ...(gate.destructive && { destructiveHint: true }), ...(gate.openWorld && { openWorldHint: true }), title: toolTitle(name) }, _meta: securitySchemes(MCP_READ_SCOPE, gate.scope) },
      (async (args: never) => {
        const started = Date.now();
        let success = true;
        try {
          assertCan(ctx, gate.resource, gate.action, gate.scope);
          assertNoNul(args);
          return ok(await run(args));
        } catch (error) {
          success = false;
          if (error instanceof McpAccessDeniedError && error.reason === MCP_ORG_PENDING_REASON) return fail("org_pending_deletion", "This organization is scheduled for deletion and is read-only. The owner can cancel the deletion.");
          if (error instanceof McpScopeRequiredError) {
            const result = fail("scope_required", `This connection was not granted the ${error.scope} scope. ${MCP_HOW_TO_ENABLE}`, { requiredScope: error.scope, howToEnable: MCP_HOW_TO_ENABLE });
            // ChatGPT shows its reconnect prompt only when a tool error carries a WWW-Authenticate challenge.
            let challenge: string | undefined;
            try {
              challenge = scopeChallenge(MCP_READ_SCOPE, error.scope);
            } catch {
              // No public URL configured (in-app callers): plain scope_required.
            }
            return challenge ? { ...result, _meta: { "mcp/www_authenticate": [challenge] } } : result;
          }
          if (error instanceof McpAccessDeniedError) return fail("forbidden", "You cannot do this in this project");
          if (error instanceof McpToolFailure) return fail(error.code, error.message);
          console.error("mcp tool failed", name, error);
          return fail("internal_error", "The request could not be completed");
        } finally {
          await logAuditEvent({
            userId: ctx.userId,
            organizationId: ctx.organizationId,
            action: "mcp_tool_call",
            resource: name,
            metadata: { clientId: ctx.clientId, projectId: ctx.projectId, scope: gate.scope, durationMs: Date.now() - started },
            success,
          });
        }
      }) as never,
    );
  };
  registerSreTools(gatedTool, ctx);

  tool("get_context", "The project this connection is scoped to, your role in it, the scopes it holds and the optional scopes it is missing (with how to enable them), and whether the organization is scheduled for deletion (then read-only)." + UNTRUSTED, "project", {}, async () => {
    const [project] = await db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(and(eq(projects.id, ctx.projectId), eq(projects.organizationId, ctx.organizationId)))
      .limit(1);
    // Writes fail with org_pending_deletion while this is true; reads keep working.
    const missingScopes = MCP_OPTIONAL_SCOPES.filter((s) => !ctx.scopes.includes(s));
    return {
      project: project ?? null,
      role: ctx.role,
      scopes: ctx.scopes,
      missingScopes,
      ...(missingScopes.length ? { howToEnable: MCP_HOW_TO_ENABLE } : {}),
      organization: { pendingDeletion: ctx.orgPendingDeletion },
    };
  });

  tool("list_tests", "List tests in the project (no scripts)." + UNTRUSTED, "test",
    { ...page, type: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.enum(TEST_TYPES)).optional(), priority: z.enum(TEST_PRIORITIES).optional(), search: z.string().trim().min(1).max(100).optional().describe("case-insensitive title match") },
    async ({ limit, cursor, type, priority, search }) => {
    const rows = await db
      .select({ id: tests.id, title: tests.title, type: tests.type, priority: tests.priority, updatedAt: tests.updatedAt })
      .from(tests)
      .where(scope(tests, [cursor ? lt(tests.id, cursor) : undefined, type ? eq(tests.type, type) : undefined, priority ? eq(tests.priority, priority) : undefined, search ? ilike(tests.title, `%${search.replace(/[\\%_]/g, "\\$&")}%`) : undefined]))
      .orderBy(desc(tests.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return {
      tests: items.map((t) => ({ ...t, title: safeText(t.title, 255), name: safeText(t.title, 255), updatedAt: iso(t.updatedAt) })),
      nextCursor,
    };
  });

  tool("get_test", "Get one test's metadata (no script)." + UNTRUSTED, "test", { id: idArg }, async ({ id }) => {
    const [t] = await db
      .select({ id: tests.id, title: tests.title, description: tests.description, type: tests.type, priority: tests.priority, createdAt: tests.createdAt, updatedAt: tests.updatedAt })
      .from(tests)
      .where(scope(tests, [eq(tests.id, id)]))
      .limit(1);
    if (!t) throw new NotFoundError("Test not found");
    return { test: { ...t, title: safeText(t.title, 255), name: safeText(t.title, 255), description: safeText(t.description), createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt) } };
  });

  tool("list_jobs", "List jobs in the project (no scripts or alert settings)." + UNTRUSTED, "job", { ...page, search: z.string().trim().min(1).max(100).optional().describe("case-insensitive name match") }, async ({ limit, cursor, search }) => {
    const rows = await db
      .select({ id: jobs.id, name: jobs.name, jobType: jobs.jobType, status: jobs.status, cronSchedule: jobs.cronSchedule, lastRunAt: jobs.lastRunAt, nextRunAt: jobs.nextRunAt })
      .from(jobs)
      .where(scope(jobs, [liveJob(), cursor ? lt(jobs.id, cursor) : undefined, search ? ilike(jobs.name, `%${search.replace(/[\\%_]/g, "\\$&")}%`) : undefined]))
      .orderBy(desc(jobs.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return { jobs: items.map((j) => ({ ...j, name: safeText(j.name, 255), lastRunAt: iso(j.lastRunAt), nextRunAt: iso(j.nextRunAt) })), nextCursor };
  });

  const runColumns = {
    id: runs.id,
    jobId: runs.jobId,
    status: runs.status,
    trigger: runs.trigger,
    location: runs.location,
    durationMs: runs.durationMs,
    startedAt: runs.startedAt,
    completedAt: runs.completedAt,
    cancelled: runCancelledSql,
  };
  // Runs carry no organization column: require the project to belong to this organization too.
  const runScope = (extra: (SQL | undefined)[]) =>
    and(
      eq(runs.projectId, ctx.projectId),
      exists(
        db
          .select({ one: projects.id })
          .from(projects)
          .where(and(eq(projects.id, ctx.projectId), eq(projects.organizationId, ctx.organizationId))),
      ),
      // Runs of a job being deleted are gone at once (runs without a job, such as playground runs, stay).
      liveRunOfLiveJob(runs.jobId),
      ...extra,
    );
  const runDto = (r: { startedAt: Date | null; completedAt: Date | null } & Record<string, unknown>) => ({
    ...r,
    startedAt: iso(r.startedAt),
    completedAt: iso(r.completedAt),
  });

  tool("list_runs", "List recent runs in the project, newest first." + UNTRUSTED, "run",
    {
      ...page,
      status: z.enum(RUN_STATUS_FILTERS).optional().describe("`cancelled` is a run a user cancelled; `error` excludes those"),
      jobId: z.string().guid().optional(),
      since,
      until,
    },
    async ({ limit, cursor, status, jobId, since: from, until: to }) => {
    // Run ids are random v4 uuids, so order by createdAt; the cursor stays the last run id and is resolved to its (createdAt, id) position.
    // Resolve the cursor once and page from that saved position, so a run deleted meanwhile cannot end the list early.
    let after: SQL | undefined;
    if (cursor) {
      // As text: the driver refuses a Date in raw SQL, and a Date would drop the microseconds and skip runs.
      const [pos] = await db.select({ createdAt: sql<string>`${runs.createdAt}::text`, id: runs.id }).from(runs).where(and(eq(runs.id, cursor), eq(runs.projectId, ctx.projectId))).limit(1);
      if (!pos) throw new McpToolFailure("invalid", "The cursor run no longer exists. List again without a cursor.");
      after = sql`(${runs.createdAt}, ${runs.id}) < (${pos.createdAt}::timestamptz, ${pos.id}::uuid)`;
    }
    const rows = await db
      .select(runColumns)
      .from(runs)
      .where(runScope([after, status ? runStatusCondition(status) : undefined, jobId ? eq(runs.jobId, jobId) : undefined, from ? gte(runs.createdAt, new Date(from)) : undefined, to ? lt(runs.createdAt, new Date(to)) : undefined]))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return { runs: items.map(runDto), nextCursor };
  });

  tool("get_run", "Get one run with a redacted, truncated error excerpt. On Cloud, a run that failed without a report shows a safe reason (the generic message, or a curated app or worker message such as a timeout) instead of the raw error. For agent tests, failure messages are clipped to 200 characters and may quote the agent's reply; prompts and replies are never returned." + UNTRUSTED, "run", { id: idArg }, async ({ id }) => {
    const [r] = await db
      .select({ ...runColumns, errorDetails: runs.errorDetails, hasReport: runHasReportSql(), hasLogs: sql<boolean>`${runs.logsS3Url} IS NOT NULL`, agentMetadata: sql<unknown>`${runs.metadata}->'agent'` })
      .from(runs)
      .where(runScope([eq(runs.id, id)]))
      .limit(1);
    if (!r) throw new NotFoundError("Run not found");
    const { errorDetails, hasReport, hasLogs, agentMetadata, ...rest } = r;
    // Numbers, tool names and clipped failures only; never prompts or replies.
    const agent = sanitizeAgentSummary({ agent: agentMetadata }, (value, max) => safeText(value, max) ?? "");
    return { run: { ...runDto(rest), error: safeText(publicRunFailureReason(rest.status, errorDetails, hasReport)),
      // A path on this app (project members only), not the storage URL.
      logsUrl: hasLogs && hasReport ? `/api/test-results/${encodeURIComponent(rest.id)}/console.log` : null, ...(agent ? { agent } : {}) } };
  });

  // Heartbeat state for heartbeat monitors (never the ping URL or token); undefined, so omitted, for other types.
  const heartbeatColumns = { enabled: monitors.enabled, frequencyMinutes: monitors.frequencyMinutes, config: monitors.config, heartbeatState: monitors.heartbeatState, createdAt: monitors.createdAt };
  const heartbeatFields = (m: Parameters<typeof heartbeatSummary>[0] & { type: string }) =>
    m.type === "heartbeat" ? { heartbeat: heartbeatSummary(m) } : {};

  // Alert thresholds and the SSL expiry alert, as the CLI shows them (the monitor's alert config is not itself returned).
  const thresholdFields = (alert: { failureThreshold?: number; recoveryThreshold?: number; alertOnSslExpiration?: boolean } | null | undefined) => ({
    failureThreshold: typeof alert?.failureThreshold === "number" ? alert.failureThreshold : null,
    recoveryThreshold: typeof alert?.recoveryThreshold === "number" ? alert.recoveryThreshold : null,
    alertOnSslExpiration: alert?.alertOnSslExpiration === true,
  });

  // Location codes that stopped reporting (worker-owned config.staleLocations), empty when none are silent.
  // Same filter as the monitor page: an entry can outlive a removed location while the monitor is paused.
  const silentLocationsOf = (config: unknown) => {
    const c = config as { staleLocations?: unknown; locationConfig?: { enabled?: unknown; locations?: unknown } } | null | undefined;
    const stale = c?.staleLocations;
    if (!stale || typeof stale !== "object" || Array.isArray(stale)) return [];
    const lc = c?.locationConfig;
    const configured = lc?.enabled === true && Array.isArray(lc.locations) && lc.locations.length > 1 ? (lc.locations as unknown[]) : [];
    return Object.keys(stale).filter((code) => configured.includes(code)).slice(0, 50).map((code) => safeText(code, 50));
  };

  tool("list_monitors", "List monitors with current status (targets are stripped of credentials and query strings). Heartbeat monitors add `heartbeat` (state, last ping, next expected ping, grace); the ping URL is never returned." + UNTRUSTED, "monitor", { ...page, status: z.enum(MONITOR_STATUS_VALUES).optional(), search: searchArg("name") }, async ({ limit, cursor, status, search }) => {
    // A heartbeat is returned with its live status, which can differ from the stored one until the worker handles its newest
    // ping. The query keeps those heartbeats, and the status that is returned decides.
    const statusMayDiffer = and(
      eq(monitors.type, "heartbeat"),
      or(
        eq(monitors.status, "pending"),
        sql`coalesce((${monitors.heartbeatState}->>'pingSeq')::bigint, 0) > coalesce((${monitors.heartbeatState}->>'evaluatedSeq')::bigint, 0)`,
      ),
    );
    const readPage = (after: string | undefined) => db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, target: monitors.target, status: monitors.status, lastCheckAt: monitors.lastCheckAt, alertConfig: monitors.alertConfig, ...heartbeatColumns })
      .from(monitors)
      .where(scope(monitors, [liveMonitor(), after ? lt(monitors.id, after) : undefined, status ? or(eq(monitors.status, status), statusMayDiffer) : undefined, search ? ilike(monitors.name, likePattern(search)) : undefined]))
      .orderBy(desc(monitors.id))
      .limit(limit + 1);
    let batch = await readPage(cursor);
    const rows = batch.filter((m) => !status || monitorStatusForRead(m) === status);
    // Rows were dropped: read on until the page is full or the list ends.
    while (rows.length <= limit && batch.length > limit) {
      batch = await readPage(batch[batch.length - 1].id);
      rows.push(...batch.filter((m) => monitorStatusForRead(m) === status));
    }
    const { items, nextCursor } = paged(rows, limit);
    return {
      monitors: items.map((m) => ({
        id: m.id,
        name: safeText(m.name, 255),
        type: m.type,
        target: safeTarget(m.target),
        status: monitorStatusForRead(m),
        lastCheckAt: iso(m.lastCheckAt),
        silentLocations: silentLocationsOf(m.config),
        ...thresholdFields(m.alertConfig),
        ...(m.type === "heartbeat" ? { frequencyMinutes: m.frequencyMinutes } : {}),
        ...heartbeatFields(m),
      })),
      nextCursor,
    };
  });

  // Lifecycle fields: ids and timestamps only. Names/emails of assignees are not exposed.
  const incidentLifecycle = {
    assigneeUserId: sreIncidents.assigneeUserId,
    commanderUserId: sreIncidents.commanderUserId,
    acknowledgedAt: sreIncidents.acknowledgedAt,
    acknowledgedByUserId: sreIncidents.acknowledgedByUserId,
    mitigatedAt: sreIncidents.mitigatedAt,
  };
  type LifecycleRow = { status: (typeof sreIncidents.$inferSelect)["status"]; acknowledgedAt: Date | null; mitigatedAt: Date | null };
  // statusLabel is the status the app shows (six values); `status` stays the stored value used by the filter.
  const lifecycleDto = (i: LifecycleRow) => ({ statusLabel: getDisplayStatus(i.status, i.acknowledgedAt).label, acknowledgedAt: iso(i.acknowledgedAt), mitigatedAt: iso(i.mitigatedAt) });

  tool("list_incidents", "List incidents, most recently updated first. `incidentNumber` is the number REST and the CLI use (`number` is a deprecated copy). `assignee` is `me`, `unassigned` or a user id." + UNTRUSTED, "sre_incident", { ...page, cursor: z.string().max(300).optional().describe("nextCursor of the previous page"), status: z.enum(INCIDENT_STATUSES).optional(), severity: z.enum(["sev1", "sev2", "sev3", "sev4"]).optional(), assignee: z.union([z.literal("me"), z.literal("unassigned"), z.string().guid()]).optional(), number: z.number().int().positive().max(2147483647).optional().describe("incident number, only when the user wrote #12, INC-12 or \"incident 12\"; digits inside a title are not a number"), search: searchArg("title"), since }, async ({ limit, cursor, status, severity, assignee, number, search, since: from }) => {
    // Ordered by last update like REST and the UI, paged by an opaque (updatedAt, id) cursor.
    const position = cursor ? decodeIncidentCursor(cursor) : null;
    const after = position ? sql`(${sreIncidents.updatedAt}, ${sreIncidents.id}) < (${position.key}::timestamptz, ${position.id}::uuid)` : undefined;
    const assigneeFilter = assignee === "unassigned" ? isNull(sreIncidents.assigneeUserId) : assignee ? eq(sreIncidents.assigneeUserId, assignee === "me" ? ctx.userId : assignee) : undefined;
    const rows = await db
      .select({ id: sreIncidents.id, incidentNumber: sreIncidents.incidentNumber, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, status: sreIncidents.status, primaryServiceId: sreIncidents.primaryServiceId, primaryServiceName: sreServices.name, createdAt: sreIncidents.createdAt, updatedAt: sreIncidents.updatedAt, cursorKey: sql<string>`${sreIncidents.updatedAt}::text`, resolvedAt: sreIncidents.resolvedAt, ...incidentLifecycle })
      .from(sreIncidents)
      .leftJoin(sreServices, and(eq(sreIncidents.primaryServiceId, sreServices.id), eq(sreServices.organizationId, ctx.organizationId), eq(sreServices.projectId, ctx.projectId)))
      .where(scope(sreIncidents, [after, status === "open" ? ne(sreIncidents.status, "resolved") : status ? eq(sreIncidents.status, status) : undefined, severity ? eq(sreIncidents.severity, severity) : undefined, assigneeFilter, number ? eq(sreIncidents.incidentNumber, number) : undefined, search ? ilike(sreIncidents.title, likePattern(search)) : undefined, from ? gte(sreIncidents.createdAt, new Date(from)) : undefined]))
      .orderBy(desc(sreIncidents.updatedAt), desc(sreIncidents.id))
      .limit(limit + 1);
    const { items } = paged(rows, limit);
    const last = items[items.length - 1];
    const nextCursor = rows.length > limit && last ? encodeIncidentCursor(last.cursorKey, last.id) : null;
    return { incidents: items.map(({ cursorKey: _key, ...i }) => ({ ...i, ...lifecycleDto(i), title: safeText(i.title, 500), primaryServiceName: safeText(i.primaryServiceName, 255), createdAt: iso(i.createdAt), updatedAt: iso(i.updatedAt), resolvedAt: iso(i.resolvedAt) })), nextCursor };
  });

  tool("get_incident", "Get one incident with its root-cause summary, post-mortem sections (null until written), assignment, acknowledgement, resolution summary and number of alerts (the opening alert plus repeats while it stayed open) and when the latest one fired." + UNTRUSTED, "sre_incident", { id: idArg }, async ({ id }) => {
    const [i] = await db
      .select({ id: sreIncidents.id, incidentNumber: sreIncidents.incidentNumber, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, status: sreIncidents.status, primaryServiceId: sreIncidents.primaryServiceId, primaryServiceName: sreServices.name, rootCauseSummary: sreIncidents.rootCauseSummary, resolutionSummary: sreIncidents.resolutionSummary, createdAt: sreIncidents.createdAt, reopenedAt: sreIncidents.reopenedAt, updatedAt: sreIncidents.updatedAt, resolvedAt: sreIncidents.resolvedAt, alertCount: sreIncidents.alertCount, lastAlertAt: sreIncidents.lastAlertAt, postmortem: sreIncidents.postmortem, ...incidentLifecycle })
      .from(sreIncidents)
      .leftJoin(sreServices, and(eq(sreIncidents.primaryServiceId, sreServices.id), eq(sreServices.organizationId, ctx.organizationId), eq(sreServices.projectId, ctx.projectId)))
      .where(scope(sreIncidents, [eq(sreIncidents.id, id)]))
      .limit(1);
    if (!i) throw new NotFoundError("Incident not found or access denied");
    const { postmortem, reopenedAt, ...rest } = i;
    return { incident: { ...rest, ...lifecycleDto(i),
      postmortem: postmortem ? { sections: Object.fromEntries(Object.entries(postmortem.sections).map(([k, v]) => [k, safeText(v) ?? ""])), generatedAt: postmortem.generatedAt ?? null, updatedAt: postmortem.updatedAt ?? null } : null, lastAlertAt: iso(i.lastAlertAt), title: safeText(i.title, 500), primaryServiceName: safeText(i.primaryServiceName, 255), rootCauseSummary: safeText(storedRootCause(i.rootCauseSummary)), // A reopen clears the resolution; the guard also hides one on an open incident that predates that.
      resolutionSummary: i.status === "resolved" ? safeText(i.resolutionSummary) : null, createdAt: iso(i.createdAt), openingAt: iso(reopenedAt ?? i.createdAt), updatedAt: iso(i.updatedAt), resolvedAt: iso(i.resolvedAt) } };
  });

  tool("get_incident_timeline", "Get an incident's timeline: the newest 500 events, oldest first. `data` is the event payload as redacted JSON text, cut at 1000 characters (so it may not parse); null for investigation evidence (findings, tool calls, evidence, recommendations, verifications)." + UNTRUSTED, "sre_incident", { incidentId: idArg }, async ({ incidentId }) => {
    const [i] = await db.select({ id: sreIncidents.id }).from(sreIncidents).where(scope(sreIncidents, [eq(sreIncidents.id, incidentId)])).limit(1);
    if (!i) throw new NotFoundError("Incident not found or access denied");
    const events = await newestIncidentTimelineEvents(incidentId);
    return { events: events.map((e) => ({
      id: e.id, eventType: e.eventType, actorType: e.actorType, actorUserId: e.actorUserId, createdAt: iso(e.createdAt),
      // Investigation evidence (reports, tool calls, findings) is never returned over MCP; the event type still shows it happened.
      data: e.eventData && !EVIDENCE_EVENT_TYPES.has(e.eventType) ? safeJson(e.eventData, 1000) : null,
    })) };
  });

  tool("list_notification_channels", "List the project's notification channels: name, type, webhook preset, enabled and delivery health. Configuration, URLs and credentials are never returned." + UNTRUSTED, "notification", page, async ({ limit, cursor }) => {
    const rows = await db
      .select({ id: notificationProviders.id, name: notificationProviders.name, type: notificationProviders.type, isEnabled: notificationProviders.isEnabled, config: notificationProviders.config })
      .from(notificationProviders)
      .where(scope(notificationProviders, [cursor ? lt(notificationProviders.id, cursor) : undefined]))
      .orderBy(desc(notificationProviders.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    const { health } = await loadProviderHealth(items.map((r) => r.id));
    return { nextCursor, channels: items.map((r) => {
      // Only the preset name is read from the decrypted config; an undecryptable one just has none.
      let preset: string | null = null;
      if (r.type === "webhook") {
        try {
          const stored: unknown = decryptNotificationProviderConfig(r.config, ctx.projectId).preset;
          preset = typeof stored === "string" && (WEBHOOK_PRESET_IDS as readonly string[]).includes(stored) ? stored : null;
        } catch { /* leave null */ }
      }
      return { id: r.id, name: safeText(r.name, 255), type: r.type, preset, enabled: r.isEnabled, health: health.get(r.id) ?? { state: "unknown", at: null } };
    }) };
  });

  tool("get_incident_policy", "Get the project's incident policy: which channels hear about incidents, unacknowledged reminders (first after N minutes, then every M, at most K) and the one escalation step. Channel and member ids only." + UNTRUSTED, "project", {}, async () => {
    // ctx.projectId is the connection's project, already bound to ctx.organizationId.
    const { autoInvestigateEnabledAt, updatedAt: _updatedAt, ...policy } = await getNotificationPolicy(ctx.projectId);
    return { policy: { ...policy, autoInvestigateEnabledAt: iso(autoInvestigateEnabledAt) } };
  });

  const onCallActor = { userId: ctx.userId, organizationId: ctx.organizationId, orgPendingDeletion: ctx.orgPendingDeletion, project: { id: ctx.projectId, userRole: ctx.role } };
  tool("get_on_call", "Get on-call: each schedule with who is on call now, who is next, any cover and the projects that use it (schedules are shared by the organization), the project's escalation policies (steps, repeats, askAgainMinutes until whoever acknowledged is asked if they are still on it, what they are used for; a step with next true pages the next person in turn of its schedule, not whoever is on call), which severities page people, and who can be on call (inProject false: not paged for this project's incidents), and for owners and admins the number of organization viewers who cannot be on call and of pending invitations for people who could be." + UNTRUSTED, "sre_incident", {}, async () => {
    const [schedules, policies, roster] = await Promise.all([listSchedules(onCallActor), listPolicies(onCallActor), listOnCallPeople(onCallActor)]);
    if (!schedules.ok) throw new McpToolFailure(schedules.code, schedules.error);
    if (!policies.ok) throw new McpToolFailure(policies.code, policies.error);
    if (!roster.ok) throw new McpToolFailure(roster.code, roster.error);
    return redactedJson({
      schedules: schedules.schedules, policies: policies.policies, severities: policies.severities, people: roster.people,
      viewersNotOnCall: roster.viewersNotOnCall, pendingInvitations: roster.pendingInvitations,
    });
  });
  tool("get_incident_paging", "Get who is being paged for an incident, who is next and when, and every page so far. question: whoever acknowledged is being asked if they are still on it, and without an answer next is paged. When nobody was paged, notPaged.reason says why: not_in_plan, no_policy, opened_before_policy, severity_not_paged, acknowledged, resolved, severity_lowered (each came before a page), too_old, nobody_reachable, or while the page waits, maintenance or checks_off. Both null: nobody was paged yet or the reason is not known. Sent means the message left Supercheck, not that someone saw it." + UNTRUSTED, "sre_incident", { id: idArg }, async ({ id }) => {
    const result = await incidentPaging(onCallActor, id);
    if (!result.ok) throw new McpToolFailure(result.code, result.error);
    return redactedJson({ paging: result.paging, notPaged: result.notPaged });
  });
  tool("list_maintenance_windows", "List maintenance windows: during one, covered monitors keep running but send no alerts, open no incidents and are left out of uptime. Omit state for every window; filter by state (active, scheduled, past) only when asked, or by a monitor or a service it covers." + UNTRUSTED, "monitor",
    { state: z.enum(["active", "scheduled", "past"]).optional(), monitorId: z.string().guid().optional(), serviceId: z.string().guid().optional() },
    async ({ state, monitorId, serviceId }) => {
      const result = await listMaintenanceWindows(
        { userId: ctx.userId, organizationId: ctx.organizationId, orgPendingDeletion: ctx.orgPendingDeletion, project: { id: ctx.projectId, userRole: ctx.role } },
        { state, monitorId, serviceId },
      );
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return { windows: result.windows.map((w) => ({
        id: w.id, title: safeText(w.title, 200), state: w.state, scope: w.scope, recurrence: w.recurrence, timezone: w.timezone,
        occurrenceStartsAt: iso(w.occurrenceStartsAt), occurrenceEndsAt: iso(w.occurrenceEndsAt), targets: w.targets,
      })) };
    });

  tool("get_maintenance_window", "Get one maintenance window: schedule, scope, targets and whether it is posted on a status page." + UNTRUSTED, "monitor", { id: idArg }, async ({ id }) => {
    const result = await getMaintenanceWindow(
      { userId: ctx.userId, organizationId: ctx.organizationId, orgPendingDeletion: ctx.orgPendingDeletion, project: { id: ctx.projectId, userRole: ctx.role } },
      id,
    );
    if (!result.ok) throw new McpToolFailure(result.code, result.error);
    const w = result.window;
    // What blocks MCP edits and deletes: an open post, or a live series that is posted between occurrences.
    return { window: {
      id: w.id, title: safeText(w.title, 200), description: safeText(w.description, 2000), state: w.state, scope: w.scope, recurrence: w.recurrence,
      timezone: w.timezone, startsOn: w.startsOn, endsOn: w.endsOn, localStartTime: w.localStartTime, durationMinutes: w.durationMinutes,
      weekdays: w.weekdays, monthDay: w.monthDay, occurrenceStartsAt: iso(w.occurrenceStartsAt), occurrenceEndsAt: iso(w.occurrenceEndsAt),
      targets: w.targets, onStatusPage: w.published,
    } };
  });

  const incidentSettings = (alert: { incidentEnabled?: boolean; incidentSeverity?: string; autoResolveIncident?: boolean } | null | undefined) => ({
    incidentSeverity: alert?.incidentSeverity && ["sev1", "sev2", "sev3", "sev4"].includes(alert.incidentSeverity) ? alert.incidentSeverity : "auto",
    autoResolveIncident: alert?.autoResolveIncident !== false,
  });

  tool("get_job", "Get one job: schedule, linked test ids, alert on/off flags and incident settings (no scripts, notification providers or trigger keys)." + UNTRUSTED, "job", { id: idArg }, async ({ id }) => {
    const [j] = await db
      .select({ id: jobs.id, name: jobs.name, description: jobs.description, jobType: jobs.jobType, status: jobs.status, cronSchedule: jobs.cronSchedule, lastRunAt: jobs.lastRunAt, nextRunAt: jobs.nextRunAt, alertConfig: jobs.alertConfig })
      .from(jobs)
      .where(scope(jobs, [liveJob(), eq(jobs.id, id)]))
      .limit(1);
    if (!j) throw new NotFoundError("Job not found");
    // Only tests of this project, so a stray cross-project link can never surface.
    const linked = await db
      .select({ testId: jobTests.testId })
      .from(jobTests)
      .innerJoin(tests, eq(tests.id, jobTests.testId))
      .where(scope(tests, [eq(jobTests.jobId, j.id)]))
      .orderBy(asc(jobTests.orderPosition))
      .limit(MAX_CHILDREN);
    const alert = j.alertConfig;
    return {
      job: {
        id: j.id,
        name: safeText(j.name, 255),
        description: safeText(j.description),
        jobType: j.jobType,
        status: j.status,
        cronSchedule: j.cronSchedule,
        lastRunAt: iso(j.lastRunAt),
        nextRunAt: iso(j.nextRunAt),
        testIds: linked.map((l) => l.testId),
        alerts: {
          enabled: alert?.enabled === true,
          alertOnFailure: alert?.alertOnFailure === true,
          alertOnSuccess: alert?.alertOnSuccess === true,
          alertOnTimeout: alert?.alertOnTimeout === true,
          ...incidentSettings(alert),
          incidentEnabled: jobIncidentsEnabled(alert),
        },
      },
    };
  });

  tool("get_monitor", "Get one monitor with non-secret check settings and alert/incident settings (headers, auth, request bodies and heartbeat ping URLs are never returned). For a heartbeat, frequencyMinutes is the expected ping interval and `heartbeat` holds its state." + UNTRUSTED, "monitor", { id: idArg }, async ({ id }) => {
    const [m] = await db
      .select({ id: monitors.id, name: monitors.name, description: monitors.description, type: monitors.type, target: monitors.target, status: monitors.status, lastCheckAt: monitors.lastCheckAt, alertConfig: monitors.alertConfig, ...heartbeatColumns })
      .from(monitors)
      .where(scope(monitors, [liveMonitor(), eq(monitors.id, id)]))
      .limit(1);
    if (!m) throw new NotFoundError("Monitor not found");
    // Allow-list of scalar settings; everything else in the config (headers, auth, body, keywords) is omitted.
    const c = m.config;
    const settings = {
      method: typeof c?.method === "string" && HTTP_METHODS.has(c.method.toUpperCase()) ? c.method.toUpperCase() : null,
      expectedStatusCodes: safeText(typeof c?.expectedStatusCodes === "string" ? c.expectedStatusCodes : null, 100),
      port: typeof c?.port === "number" ? c.port : null,
      protocol: c?.protocol === "tcp" || c?.protocol === "udp" ? c.protocol : null,
      timeoutSeconds: typeof c?.timeoutSeconds === "number" ? c.timeoutSeconds : null,
      enableSslCheck: typeof c?.enableSslCheck === "boolean" ? c.enableSslCheck : null,
      sslDaysUntilExpirationWarning: typeof c?.sslDaysUntilExpirationWarning === "number" ? c.sslDaysUntilExpirationWarning : null,
      sslCheckFrequencyHours: typeof c?.sslCheckFrequencyHours === "number" ? c.sslCheckFrequencyHours : null,
      // Model and limits only: never the prompt, the secret name or any key.
      aiEndpoint: c?.aiEndpoint
        ? {
            model: safeText(typeof c.aiEndpoint.model === "string" ? c.aiEndpoint.model : null, 200),
            firstTokenTimeoutMs: typeof c.aiEndpoint.firstTokenTimeoutMs === "number" ? c.aiEndpoint.firstTokenTimeoutMs : 15000,
            expectTextSet: typeof c.aiEndpoint.expectText === "string" && c.aiEndpoint.expectText !== "",
          }
        : null,
      // Tool names come from the customer's server (untrusted). Never the call arguments, header name or secret name.
      mcp: c?.mcp
        ? {
            protocol: c.mcp.protocol === "2025" || c.mcp.protocol === "2026" ? c.mcp.protocol : "auto",
            requiredTools: Array.isArray(c.mcp.requiredTools)
              ? c.mcp.requiredTools.filter((t): t is string => typeof t === "string").slice(0, 50).map((t) => safeText(t, 128))
              : [],
            toolCallName: safeText(typeof c.mcp.toolCall?.name === "string" ? c.mcp.toolCall.name : null, 128),
            toolCount: Array.isArray(c.mcpState?.baseline?.tools) ? c.mcpState.baseline.tools.length : null,
            lastChangeAt: Array.isArray(c.mcpState?.changes) ? safeText(c.mcpState.changes.at(-1)?.at ?? null, 40) : null,
          }
        : null,
    };
    let latestAi: Record<string, unknown> | null = null;
    if (c?.aiEndpoint) {
      const [latest] = await db
        .select({ ai: sql<Record<string, unknown> | null>`${monitorResults.details}->'ai'` })
        .from(monitorResults)
        .where(eq(monitorResults.monitorId, m.id))
        .orderBy(desc(monitorResults.checkedAt))
        .limit(1);
      const ai = latest?.ai;
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
      latestAi = ai
        ? {
            firstTokenMs: num(ai.firstTokenMs),
            totalMs: num(ai.totalMs),
            servedModel: safeText(typeof ai.servedModel === "string" ? ai.servedModel : null, 200),
            promptTokens: num(ai.promptTokens),
            completionTokens: num(ai.completionTokens),
            totalTokens: num(ai.totalTokens),
          }
        : null;
    }
    const loc = c?.locationConfig;
    const locations = loc?.enabled === true && Array.isArray(loc.locations)
      ? loc.locations.filter((r): r is string => typeof r === "string").slice(0, 50).map((r) => safeText(r, 50))
      : [];
    return {
      monitor: {
        id: m.id,
        name: safeText(m.name, 255),
        description: safeText(m.description),
        type: m.type,
        target: safeTarget(m.target),
        status: monitorStatusForRead(m),
        enabled: m.enabled,
        frequencyMinutes: m.frequencyMinutes,
        lastCheckAt: iso(m.lastCheckAt),
        locations,
        silentLocations: silentLocationsOf(c),
        locationStrategy: locations.length ? (loc?.strategy ?? "majority") : null,
        locationThreshold: locations.length && typeof loc?.threshold === "number" ? loc.threshold : null,
        settings,
        ...(latestAi ? { latestAi } : {}),
        ...heartbeatFields(m),
        alerts: {
          enabled: m.alertConfig?.enabled === true,
          alertOnFailure: m.alertConfig?.alertOnFailure === true,
          alertOnRecovery: m.alertConfig?.alertOnRecovery === true,
          ...thresholdFields(m.alertConfig),
          ...incidentSettings(m.alertConfig),
          // A monitor with alerts off opens incidents only when opted in.
          incidentEnabled: incidentsEnabled(m.alertConfig),
          ...(m.alertConfig?.warnings ? { warnings: m.alertConfig.warnings } : {}),
        },
      },
    };
  });

  const coverageStatusSql = (status: (typeof COVERAGE_STATUSES)[number]) =>
    // A requirement without a snapshot has not been evaluated: the app reports it as "missing".
    sql`(${requirementCoverageSnapshots.status} = ${status} OR (${requirementCoverageSnapshots.status} IS NULL AND ${status} = 'missing'))`;

  tool(
    "list_requirements",
    "List requirements with coverage status." + UNTRUSTED,
    "requirement",
    { ...page, coverageStatus: z.enum(COVERAGE_STATUSES).optional() },
    async ({ limit, cursor, coverageStatus }) => {
      const rows = await db
        .select({ id: requirements.id, title: requirements.title, priority: requirements.priority, coverageStatus: requirementCoverageSnapshots.status, linkedTestCount: requirementCoverageSnapshots.linkedTestCount, updatedAt: requirements.updatedAt })
        .from(requirements)
        .leftJoin(requirementCoverageSnapshots, eq(requirementCoverageSnapshots.requirementId, requirements.id))
        .where(scope(requirements, [cursor ? lt(requirements.id, cursor) : undefined, coverageStatus ? coverageStatusSql(coverageStatus) : undefined]))
        .orderBy(desc(requirements.id))
        .limit(limit + 1);
      const { items, nextCursor } = paged(rows, limit);
      return {
        requirements: items.map((r) => ({
          id: r.id,
          title: safeText(r.title, 500),
          priority: r.priority,
          coverageStatus: r.coverageStatus ?? "missing",
          linkedTestCount: r.linkedTestCount ?? 0,
          updatedAt: iso(r.updatedAt),
        })),
        nextCursor,
      };
    },
  );

  tool("get_requirement", "Get one requirement with its linked tests and coverage counts." + UNTRUSTED, "requirement", { id: idArg }, async ({ id }) => {
    const [r] = await db
      .select({ id: requirements.id, title: requirements.title, description: requirements.description, priority: requirements.priority, externalId: requirements.externalId, externalUrl: requirements.externalUrl, updatedAt: requirements.updatedAt, coverageStatus: requirementCoverageSnapshots.status, linkedTestCount: requirementCoverageSnapshots.linkedTestCount, passedTestCount: requirementCoverageSnapshots.passedTestCount, failedTestCount: requirementCoverageSnapshots.failedTestCount, lastEvaluatedAt: requirementCoverageSnapshots.lastEvaluatedAt })
      .from(requirements)
      .leftJoin(requirementCoverageSnapshots, eq(requirementCoverageSnapshots.requirementId, requirements.id))
      .where(scope(requirements, [eq(requirements.id, id)]))
      .limit(1);
    if (!r) throw new NotFoundError("Requirement not found");
    const linked = await db
      .select({ id: tests.id, title: tests.title, type: tests.type })
      .from(testRequirements)
      .innerJoin(tests, eq(tests.id, testRequirements.testId))
      .where(scope(tests, [eq(testRequirements.requirementId, r.id)]))
      .orderBy(desc(tests.id))
      .limit(MAX_CHILDREN);
    // Tags live in requirement_tags; the legacy comma-separated column is not maintained.
    const tagRows = await db
      .select({ name: tags.name })
      .from(requirementTags)
      .innerJoin(tags, eq(tags.id, requirementTags.tagId))
      .where(and(eq(requirementTags.requirementId, r.id), eq(tags.projectId, ctx.projectId), eq(tags.organizationId, ctx.organizationId)))
      .orderBy(tags.name)
      .limit(MAX_CHILDREN);
    return {
      requirement: {
        id: r.id,
        title: safeText(r.title, 500),
        description: safeText(r.description),
        priority: r.priority,
        tags: tagRows.map((t) => safeText(t.name, 100)),
        externalId: safeText(r.externalId, 255),
        externalUrl: r.externalUrl ? safeExternalUrl(r.externalUrl) : null,
        updatedAt: iso(r.updatedAt),
        coverage: {
          status: r.coverageStatus ?? "missing",
          linkedTestCount: r.linkedTestCount ?? 0,
          passedTestCount: r.passedTestCount ?? 0,
          failedTestCount: r.failedTestCount ?? 0,
          lastEvaluatedAt: iso(r.lastEvaluatedAt ?? null),
        },
        tests: linked.map((t) => ({ id: t.id, title: safeText(t.title, 255), type: t.type })),
      },
    };
  });

  // status_pages.project_id is nullable; like the app's own listing, match organization AND project exactly.
  tool("list_status_pages", "List status pages (subscribers are never exposed)." + UNTRUSTED, "status_page", page, async ({ limit, cursor }) => {
    const rows = await db
      .select({ id: statusPages.id, name: statusPages.name, status: statusPages.status, subdomain: statusPages.subdomain, address: statusPages.address, customDomain: statusPages.customDomain, customDomainVerified: statusPages.customDomainVerified, headline: statusPages.headline })
      .from(statusPages)
      .where(scope(statusPages, [cursor ? lt(statusPages.id, cursor) : undefined]))
      .orderBy(desc(statusPages.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return { statusPages: items.map(statusPageDto), nextCursor };
  });

  tool("get_status_page", "Get one status page with its components and the monitors behind them (subscribers are never exposed)." + UNTRUSTED, "status_page", { id: idArg }, async ({ id }) => {
    const [p] = await db
      .select({ id: statusPages.id, name: statusPages.name, status: statusPages.status, subdomain: statusPages.subdomain, address: statusPages.address, customDomain: statusPages.customDomain, customDomainVerified: statusPages.customDomainVerified, headline: statusPages.headline })
      .from(statusPages)
      .where(scope(statusPages, [eq(statusPages.id, id)]))
      .limit(1);
    if (!p) throw new NotFoundError("Status page not found");
    const components = await db
      .select({ id: statusPageComponents.id, name: statusPageComponents.name, description: statusPageComponents.description, position: statusPageComponents.position })
      .from(statusPageComponents)
      .where(eq(statusPageComponents.statusPageId, p.id))
      .orderBy(asc(statusPageComponents.position), asc(statusPageComponents.id))
      .limit(MAX_CHILDREN);
    const links = components.length
      ? await db
          .select({ componentId: statusPageComponentMonitors.componentId, monitorId: statusPageComponentMonitors.monitorId })
          .from(statusPageComponentMonitors)
          .where(inArray(statusPageComponentMonitors.componentId, components.map((c) => c.id)))
      : [];
    return {
      statusPage: {
        ...statusPageDto(p),
        components: components.map((c) => ({
          id: c.id,
          name: safeText(c.name, 255),
          description: safeText(c.description),
          position: c.position,
          monitorIds: links.filter((l) => l.componentId === c.id).map((l) => l.monitorId),
        })),
      },
    };
  });

  const serviceColumns = {
    id: sreServices.id,
    name: sreServices.name,
    description: sreServices.description,
    tier: sreServices.tier,
    environment: sreServices.environment,
    ownerTeam: sreServices.ownerTeam,
    tags: sreServices.tags,
    status: sreServices.status,
  };
  const serviceDto = (s: { id: string; name: string; description: string | null; tier: string; environment: string | null; ownerTeam: string | null; tags: string[] | null; status: string }) => ({
    id: s.id,
    name: safeText(s.name, 100),
    description: safeText(s.description, 1000),
    tier: s.tier,
    environment: safeText(s.environment, 50),
    ownerTeam: safeText(s.ownerTeam, 100),
    tags: (Array.isArray(s.tags) ? s.tags : []).filter((t) => typeof t === "string").slice(0, 50).map((t) => safeText(t, 100)),
    status: s.status,
  });

  tool("list_services", "List services in the service catalog (merged services are hidden)." + UNTRUSTED, "sre_service", page, async ({ limit, cursor }) => {
    const rows = await db
      .select(serviceColumns)
      .from(sreServices)
      .where(scope(sreServices, [ne(sreServices.status, "merged"), cursor ? lt(sreServices.id, cursor) : undefined]))
      .orderBy(desc(sreServices.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return { services: items.map(serviceDto), nextCursor };
  });

  tool("get_service", "Get one service with dependencies, owning teams and current health." + UNTRUSTED, "sre_service", { id: idArg }, async ({ id }) => {
    const [s] = await db
      .select({ ...serviceColumns, repoUrl: sreServices.repoUrl })
      .from(sreServices)
      .where(scope(sreServices, [eq(sreServices.id, id)]))
      .limit(1);
    if (!s) throw new NotFoundError("Service not found");
    const edges = await db
      .select({ sourceServiceId: sreServiceDependencies.sourceServiceId, targetServiceId: sreServiceDependencies.targetServiceId })
      .from(sreServiceDependencies)
      .where(scope(sreServiceDependencies, [eq(sreServiceDependencies.status, "active"), or(eq(sreServiceDependencies.sourceServiceId, s.id), eq(sreServiceDependencies.targetServiceId, s.id))]))
      .limit(MAX_CHILDREN);
    const otherIds = [...new Set(edges.map((e) => (e.sourceServiceId === s.id ? e.targetServiceId : e.sourceServiceId)))];
    const others = otherIds.length
      ? await db.select({ id: sreServices.id, name: sreServices.name }).from(sreServices).where(scope(sreServices, [inArray(sreServices.id, otherIds)]))
      : [];
    const ref = (serviceId: string) => {
      const o = others.find((x) => x.id === serviceId);
      return o ? { id: o.id, name: safeText(o.name, 100) } : null;
    };
    // Teams only: user and Slack owner references can be personal identifiers.
    const owners = await db
      .select({ ownerRef: sreServiceOwners.ownerRef, role: sreServiceOwners.role })
      .from(sreServiceOwners)
      .where(and(eq(sreServiceOwners.serviceId, s.id), eq(sreServiceOwners.ownerType, "team")))
      .limit(MAX_CHILDREN);
    const health = await getServiceHealth({ organizationId: ctx.organizationId, projectId: ctx.projectId, serviceId: s.id });
    return {
      service: {
        ...serviceDto(s),
        repoUrl: s.repoUrl ? safeTarget(s.repoUrl) : null,
        dependsOn: edges.filter((e) => e.sourceServiceId === s.id).map((e) => ref(e.targetServiceId)).filter(Boolean),
        dependedOnBy: edges.filter((e) => e.targetServiceId === s.id).map((e) => ref(e.sourceServiceId)).filter(Boolean),
        owners: owners.map((o) => ({ team: safeText(o.ownerRef, 200), role: o.role })),
        latestHealth: { health: health.health, healthScore: health.healthScore, explanation: health.explanation },
      },
    };
  });

  tool(
    "list_deployments",
    "List recorded deploys in this project, newest first. Filter by service name, environment or time." + UNTRUSTED,
    "sre_service",
    {
      service: searchArg("exact service name").describe("service name (case-insensitive exact match)"),
      environment: z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9._-]+$/).optional(),
      since: since.describe("ISO 8601 time; only deploys that started (deployedAt) at or after it"),
      limit: z.number().int().min(1).max(DEPLOYMENT_LIST_LIMIT).default(20),
    },
    async ({ service, environment, since: from, limit }) => {
      const { deployments, truncated } = await listDeployments(
        { organizationId: ctx.organizationId, projectId: ctx.projectId },
        { service, environment, since: from ? new Date(from) : undefined, limit },
      );
      return {
        deployments: deployments.map((d) => ({
          id: d.id,
          serviceId: d.serviceId,
          service: safeText(d.serviceName, 100),
          environment: safeText(d.environment, 50),
          version: safeText(d.version, 128),
          status: d.status,
          commitSha: d.commitSha,
          commitMessage: safeText(d.commitMessage, 500),
          author: safeText(d.author, 200),
          url: d.url ? safeTarget(d.url) : null,
          source: d.source,
          deployedAt: iso(d.deployedAt),
          finishedAt: iso(d.finishedAt),
        })),
        truncated,
      };
    },
  );

  // Variables carry no organization column: require the project to belong to this organization too.
  tool("list_variables", "List variable names and types. Values are never returned." + UNTRUSTED, "variable", page, async ({ limit, cursor }) => {
    const rows = await db
      .select({ id: projectVariables.id, key: projectVariables.key, type: projectVariables.type, isSecret: projectVariables.isSecret, description: projectVariables.description, updatedAt: projectVariables.updatedAt })
      .from(projectVariables)
      .where(
        and(
          eq(projectVariables.projectId, ctx.projectId),
          exists(
            db
              .select({ one: projects.id })
              .from(projects)
              .where(and(eq(projects.id, ctx.projectId), eq(projects.organizationId, ctx.organizationId))),
          ),
          cursor ? lt(projectVariables.id, cursor) : undefined,
        ),
      )
      .orderBy(desc(projectVariables.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return {
      variables: items.map((v) => ({ id: v.id, key: safeText(v.key, 255), type: v.type, isSecret: v.isSecret, description: safeText(v.description, 1000), updatedAt: iso(v.updatedAt) })),
      nextCursor,
    };
  });

  const investigationColumns = {
    id: sreInvestigationRuns.id,
    incidentId: sreInvestigationRuns.incidentId,
    agentType: sreInvestigationRuns.agentType,
    status: sreInvestigationRuns.status,
    startedAt: sreInvestigationRuns.startedAt,
    completedAt: sreInvestigationRuns.completedAt,
    durationMs: sreInvestigationRuns.durationMs,
    confidenceScore: sreInvestigationRuns.confidenceScore,
  };
  const investigationDto = (r: { id: string; incidentId: string | null; agentType: string; status: string; startedAt: Date; completedAt: Date | null; durationMs: number | null; confidenceScore: string | null }) => ({
    id: r.id,
    incidentId: r.incidentId,
    agentType: r.agentType,
    status: r.status,
    startedAt: iso(r.startedAt),
    completedAt: iso(r.completedAt),
    durationMs: r.durationMs,
    confidenceScore: num(r.confidenceScore),
  });

  tool("list_investigations", "List AI SRE investigation runs, newest first (summary fields only)." + UNTRUSTED, "sre_investigation", { ...page, incidentId: z.string().guid().optional() }, async ({ limit, cursor, incidentId }) => {
    const rows = await db
      .select(investigationColumns)
      .from(sreInvestigationRuns)
      .where(scope(sreInvestigationRuns, [cursor ? lt(sreInvestigationRuns.id, cursor) : undefined, incidentId ? eq(sreInvestigationRuns.incidentId, incidentId) : undefined]))
      .orderBy(desc(sreInvestigationRuns.id))
      .limit(limit + 1);
    const { items, nextCursor } = paged(rows, limit);
    return { investigations: items.map(investigationDto), nextCursor };
  });

  tool("get_investigation", "Get one investigation with its root-cause hypothesis, recommendations and, for an evidence brief, its text as briefSummary (no prompts, agent state, evidence or cost)." + UNTRUSTED, "sre_investigation", { id: idArg }, async ({ id }) => {
    const [r] = await db
      .select({ ...investigationColumns, rootCauseHypothesis: sreInvestigationRuns.rootCauseHypothesis, briefSummary: sql<string | null>`case when ${sreInvestigationRuns.agentType} = 'sre_ai' then ${sreInvestigationRuns.agentStateSnapshot}->>'summary' end` })
      .from(sreInvestigationRuns)
      .where(scope(sreInvestigationRuns, [eq(sreInvestigationRuns.id, id)]))
      .limit(1);
    if (!r) throw new NotFoundError("Investigation not found");
    // The run was just scoped to this project; recommendations hang off it.
    const recs = await db
      .select({ id: sreInvestigationRecommendations.id, recommendationText: sreInvestigationRecommendations.recommendationText, stepCount: sreInvestigationRecommendations.stepCount, confidenceScore: sreInvestigationRecommendations.confidenceScore, applicationStatus: sreInvestigationRecommendations.applicationStatus, createdAt: sreInvestigationRecommendations.createdAt })
      .from(sreInvestigationRecommendations)
      .where(eq(sreInvestigationRecommendations.investigationRunId, r.id))
      .orderBy(desc(sreInvestigationRecommendations.id))
      .limit(MAX_CHILDREN);
    return {
      investigation: {
        ...investigationDto(r),
        rootCauseHypothesis: safeText(r.rootCauseHypothesis),
        // The text of an evidence brief (agentType sre_ai); null for other runs.
        briefSummary: safeText(r.briefSummary),
        recommendations: recs.map((x) => ({
          id: x.id,
          text: safeText(x.recommendationText, 2000),
          stepCount: x.stepCount,
          confidenceScore: num(x.confidenceScore),
          applicationStatus: x.applicationStatus,
          createdAt: iso(x.createdAt),
        })),
      },
    };
  });

  tool("prepare_local_authoring", "Commands for creating or editing tests, requirements and status pages, which are authored through the supercheck CLI rather than this server.", "project", {}, async () => ({
    note: "In a repo, a test file's type comes from a `// @type <type>` header line, for example `// @type agent` (no line means browser).",
    commands: ["npm i -g @supercheck/cli", "supercheck login", "supercheck init", "supercheck test create", "supercheck deploy", "supercheck requirement --help", "supercheck pull", "supercheck diff"],
  }));
}

class NotFoundError extends Error {}
