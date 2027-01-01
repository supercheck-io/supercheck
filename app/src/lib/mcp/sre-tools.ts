import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { requireSreSubscription } from "@/app/api/sre/_auth";
import { assertCanStartSreInvestigation, SreInvestigationBillingError, withSreTriageAdmission } from "@/lib/sre/investigation-billing";
import { sreBillingErrorMessage } from "@/lib/sre/billing-error-messages";
import { checkSreDailyTokenLimit } from "@/lib/sre/sre-daily-token-limit";
import { checkSreEvidenceBriefRateLimit, checkSreIncidentUpdateRateLimit, checkSreInvestigationRateLimit, checkSreTriageRateLimit } from "@/lib/sre/sre-rate-limiter";
import { createManualIncident, updateIncidentResources } from "@/lib/sre/manual-incident";
import { findOpenSimilarIncidents } from "@/lib/sre/similar-incidents";
import { cancelMaintenanceWindow, createMaintenanceWindow, deleteMaintenanceWindow, endMaintenanceWindow, extendMaintenanceWindow, updateMaintenanceWindow } from "@/lib/maintenance/windows";
import { addCover, escalateNow, passTo } from "@/lib/on-call/manage";
import { acknowledgeIncident, addIncidentUpdate, assignIncident, MAX_INCIDENT_UPDATE_LENGTH, MAX_RESOLUTION_SUMMARY_LENGTH, resolveIncident } from "@/lib/sre/incident-lifecycle";
import { editIncident, INCIDENT_EDITABLE_STATUSES, INCIDENT_SEVERITIES } from "@/lib/sre/incident-edit";
import { expectedUpdatedAtSchema, postmortemSaveSectionsSchema } from "@/lib/sre/postmortem-format";
import { savePostmortem } from "@/lib/sre/postmortem-save";
import { investigationGuidanceSchema } from "@/lib/sre/feedback-note";
import { generateEvidenceBrief } from "@/lib/sre/evidence-brief-generator";
import { completeSreEvidenceBrief, startSreEvidenceBrief } from "@/lib/sre/evidence-brief-orchestrator";
import { isSreEnabled } from "@/sre/lib/feature-gates";
import { completeSreIncidentInvestigation, startSreIncidentInvestigation } from "@/sre/lib/investigation-runner";
import { completeSreIncidentTriage, startSreIncidentTriage } from "@/sre/lib/triage-runner";
import { createLogger } from "@/lib/logger/index";
import { and, eq, gte } from "drizzle-orm";
import { sreIncidents, sreInvestigationRuns } from "@/db/schema";
import { STALE_RUN_AFTER_MS } from "@/sre/lib/stale-run-recovery";
import { db } from "@/utils/db";
import { assertCan, type McpCallContext } from "./context";
import { MCP_INCIDENTS_WRITE_SCOPE, MCP_SRE_SCOPE, UNTRUSTED } from "./config";
import { redactedJson, safeText } from "./redact";

const logger = createLogger({ module: "mcp-sre-tools" }) as { error: (data: unknown, message?: string) => void };

/** A refusal the tool turns into `fail(code, message)`. */
export class McpToolFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** PostgreSQL rejects a NUL byte in text and jsonb, so refuse it as invalid input (the REST routes do the same). */
export function assertNoNul(args: unknown) {
  JSON.stringify(args, (key, value) => {
    if (key.includes("\u0000") || (typeof value === "string" && value.includes("\u0000"))) {
      throw new McpToolFailure("invalid", "Text cannot contain NUL characters");
    }
    return value;
  });
}

// openWorld: the call can reach people or systems outside Supercheck (notification emails and channels, or live connectors).
type Gate = { resource: Parameters<typeof assertCan>[1]; action: string; scope: string; destructive?: boolean; openWorld?: boolean };
export type ToolRegistrar = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  gate: Gate,
  shape: S,
  run: (args: z.output<z.ZodObject<S>>) => Promise<Record<string, unknown>>,
) => void;

// Lowercase every id argument (incident, window, service, monitor and user ids), so a differently cased id
// shares the same rate-limit bucket and matches the same row, as the REST routes do.
const idArg = z.string().guid().transform((value) => value.toLowerCase());

function retryMessage(limit: { unavailable?: boolean }, what: string) {
  return limit.unavailable ? `${what} rate limiter is temporarily unavailable. Try again shortly.` : `${what} rate limit reached. Wait before starting another run.`;
}

/** The tool failure code for a run the runner refused to start. */
const startFailureCode = (status: number) =>
  status === 404 ? "not_found" : status === 402 ? "subscription_required" : status === 409 ? "conflict" : "internal_error";

/** Same checks, in the same order, as the REST routes that start AI SRE work. */
async function startGate(ctx: McpCallContext, kind: "triage" | "investigate" | "brief", incidentId: string, liveConnectors = false) {
  if (!isSreEnabled()) throw new McpToolFailure("feature_disabled", "AI SRE is not enabled on this server");
  assertCan(ctx, "sre_incident", "investigate", MCP_SRE_SCOPE);
  assertCan(ctx, "sre_investigation", "investigate", MCP_SRE_SCOPE);
  // Refused before any limiter slot is spent, as in the REST route.
  if (liveConnectors) assertCan(ctx, "sre_connector", "investigate", MCP_SRE_SCOPE);
  if (kind !== "investigate") {
    const denied = await requireSreSubscription(ctx.organizationId, { allowTrial: kind === "triage" });
    if (denied) {
      const body = (await denied.json().catch(() => ({}))) as { error?: string };
      throw new McpToolFailure(denied.status === 503 ? "unavailable" : "subscription_required", body.error ?? "An active plan is required");
    }
  }
  // Triage and briefs run detached, so a missing incident must be refused here, not logged later.
  const [incident] = await db.select({ id: sreIncidents.id }).from(sreIncidents)
    .where(and(eq(sreIncidents.id, incidentId), eq(sreIncidents.organizationId, ctx.organizationId), eq(sreIncidents.projectId, ctx.projectId))).limit(1);
  if (!incident) throw new McpToolFailure("not_found", "Incident not found or access denied");
  // Triage and briefs run detached, so a run already in flight (the runner's one-active-run 409) is refused here,
  // not just logged. Runs older than the stale window do not count: the runner recovers them when it starts.
  if (kind !== "investigate") {
    const [active] = await db.select({ id: sreInvestigationRuns.id }).from(sreInvestigationRuns).where(and(
      eq(sreInvestigationRuns.organizationId, ctx.organizationId), eq(sreInvestigationRuns.projectId, ctx.projectId),
      eq(sreInvestigationRuns.incidentId, incidentId), eq(sreInvestigationRuns.agentType, kind === "triage" ? "triage" : "sre_ai"),
      eq(sreInvestigationRuns.status, "running"), gte(sreInvestigationRuns.startedAt, new Date(Date.now() - STALE_RUN_AFTER_MS)),
    )).limit(1);
    if (active) throw new McpToolFailure("conflict", `A ${kind === "triage" ? "triage" : "evidence brief"} run is already in progress for this incident`);
  }
  const limit = await (kind === "triage" ? checkSreTriageRateLimit : kind === "brief" ? checkSreEvidenceBriefRateLimit : checkSreInvestigationRateLimit)(ctx.userId, incidentId);
  if (!limit.allowed) throw new McpToolFailure(limit.unavailable ? "unavailable" : "rate_limited", retryMessage(limit, kind));
  // A brief over the daily AI limit is still written, from the evidence alone (as in the app and the CLI).
  if (kind !== "brief") {
    const daily = await checkSreDailyTokenLimit(ctx.organizationId);
    if (!daily.allowed) throw new McpToolFailure(daily.unavailable ? "unavailable" : "daily_limit", "The daily AI limit for this organization is reached or unavailable");
    try {
      // Triage refuses an exhausted trial allowance inside the detached runner; run the same admission check now (no row is created).
      if (kind === "triage") await withSreTriageAdmission(ctx.organizationId, async () => null);
      else await assertCanStartSreInvestigation(ctx.organizationId);
    } catch (error) {
      if (error instanceof SreInvestigationBillingError) throw new McpToolFailure("subscription_required", sreBillingErrorMessage(error.code));
      throw error;
    }
  }
}

const POLL = "Poll with get_investigation (investigationRunId) or list_investigations (incidentId); this call returns before the run finishes.";

/** Incident write tools (mcp:incidents:write) and AI SRE start tools (mcp:sre). Always registered; each call checks RBAC, then the scope. */
export function registerSreTools(tool: ToolRegistrar, ctx: McpCallContext): void {
  const actor = { organizationId: ctx.organizationId, projectId: ctx.projectId, userId: ctx.userId };
  const write = { resource: "sre_incident", action: "update", scope: MCP_INCIDENTS_WRITE_SCOPE } as const;
  // OpenAI plugin guideline 6.3: only additive writes are non-destructive. Overwrites, status changes and sends that cannot be unsent are destructive.
  const changing = { ...write, destructive: true } as const;
  // These email participants and post to the project's notification channels.
  const notifying = { ...changing, openWorld: true } as const;

  async function lifecycle<T extends { ok: boolean }>(incidentId: string, run: () => Promise<T>) {
    const limit = await checkSreIncidentUpdateRateLimit(ctx.userId, incidentId);
    if (!limit.allowed) throw new McpToolFailure("rate_limited", "Too many incident updates. Try again shortly.");
    const result = (await run()) as unknown as { ok: true; incident: { id: string; incidentNumber: number }; changed: boolean; acknowledgedBy?: string; stillOnIt?: true } | { ok: false; code: string; error: string };
    if (!result.ok) throw new McpToolFailure(result.code === "not_found" ? "not_found" : result.code, result.error);
    return { incidentNumber: result.incident.incidentNumber, changed: result.changed, ...(result.stillOnIt ? { stillOnIt: true } : {}), ...(result.acknowledgedBy ? { acknowledgedBy: result.acknowledgedBy } : {}) };
  }

  tool("assign_incident", "Assign an incident, or set its commander. Pass assigneeUserId null to unassign. The assignee must be someone who can act on the incident." + UNTRUSTED, notifying,
    { id: idArg, assigneeUserId: idArg.nullable(), role: z.enum(["assignee", "commander"]).default("assignee") },
    ({ id, assigneeUserId, role }) => lifecycle(id, () => assignIncident(actor, id, assigneeUserId, role)));
  const onCallActor = { userId: ctx.userId, organizationId: ctx.organizationId, orgPendingDeletion: ctx.orgPendingDeletion, project: { id: ctx.projectId, userRole: ctx.role } };
  tool("escalate_incident", "Page the next step of the incident's escalation policy now instead of waiting. Reaches a real person: only when the user asked. Pass the position from get_incident_paging, so a step that ran in between is not skipped. A conflict means nobody is being paged, or paging already moved on." + UNTRUSTED, notifying,
    { id: idArg, position: z.number().int().min(1).max(32_767) },
    async ({ id, position }) => {
      const result = await escalateNow(onCallActor, id, position);
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return { escalated: true };
    });
  tool("pass_incident_page", "Page someone else for this incident now. Reaches a real person: only when the user asked. Take the user id from the people in get_on_call." + UNTRUSTED, notifying,
    { id: idArg, userId: idArg },
    async ({ id, userId }) => {
      const result = await passTo(onCallActor, id, userId);
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return { passed: true };
    });
  tool("add_on_call_cover", "Put someone on call for a while instead of the schedule's rotation. They are paged during that time. Take the ids from get_on_call." + UNTRUSTED, notifying,
    { scheduleId: idArg, userId: idArg, startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }) },
    async ({ scheduleId, ...cover }) => {
      const result = await addCover(onCallActor, scheduleId, cover);
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return redactedJson({ schedule: result.schedule });
    });
  tool("create_incident", "Declare an incident by hand, for an outage no monitor caught (for example a user report). Sends the project's incident notifications. Optionally list affected services and monitors: their next alerts join this incident. It never posts to a public status page." + UNTRUSTED,
    { resource: "sre_incident", action: "create", scope: MCP_INCIDENTS_WRITE_SCOPE, openWorld: true, destructive: true },
    {
      title: z.string().trim().min(1).max(500),
      severity: z.enum(["sev1", "sev2", "sev3", "sev4"]).default("sev3"),
      summary: z.string().trim().max(4000).nullish(),
      primaryServiceId: idArg.nullish(),
      affectedServiceIds: z.array(idArg).max(50).default([]),
      affectedMonitorIds: z.array(idArg).max(50).default([]),
      commanderUserId: idArg.nullish(),
    },
    async ({ affectedServiceIds, affectedMonitorIds, ...input }) => {
      const result = await createManualIncident(
        { userId: ctx.userId, organizationId: ctx.organizationId, orgPendingDeletion: ctx.orgPendingDeletion, project: { id: ctx.projectId, userRole: ctx.role } },
        // No statusPage: public posts and subscriber emails stay out of reach of a model-driven client.
        { ...input, affected: { serviceIds: affectedServiceIds, monitorIds: affectedMonitorIds }, statusPage: null },
        "mcp",
      );
      if (!result.ok) throw new McpToolFailure(result.code === "forbidden" ? "forbidden" : result.code, result.error);
      // Repeated prompts or retries can declare the same outage twice: name the open incidents that look alike.
      const similarOpen = await findOpenSimilarIncidents({
        organizationId: ctx.organizationId, projectId: ctx.projectId, incidentId: result.incident.id,
        title: input.title, primaryServiceId: input.primaryServiceId ?? null,
      }).catch((error) => { logger.error({ err: error }, "MCP similar-incident lookup failed"); return []; });
      return {
        id: result.incident.id, incidentNumber: result.incident.incidentNumber, ...(result.warning ? { warning: result.warning } : {}),
        ...(similarOpen.length ? {
          similarOpen: similarOpen.map((i) => ({ id: i.id, incidentNumber: i.incidentNumber, title: safeText(i.title, 200), status: i.status })),
          note: "Other open incidents look like the same outage. Ask the user whether this one is a duplicate before working on it.",
        } : {}),
      };
    });
  // Creating a window mutes alerts and incidents for what it covers, so every window tool is destructive too.
  const windowWrite = { resource: "monitor", action: "update", scope: MCP_INCIDENTS_WRITE_SCOPE, destructive: true } as const;
  const windowActor = () => ({ userId: ctx.userId, organizationId: ctx.organizationId, orgPendingDeletion: ctx.orgPendingDeletion, project: { id: ctx.projectId, userRole: ctx.role } });
  const windowOut = (result: { ok: true; window: { id: string; state: string; occurrenceStartsAt: Date | null; occurrenceEndsAt: Date | null }; overlapsWith?: Array<{ id: string; title: string }> } | { ok: false; code: string; error: string }) => {
    if (!result.ok) throw new McpToolFailure(result.code, result.error);
    return {
      id: result.window.id,
      state: result.window.state,
      occurrenceStartsAt: result.window.occurrenceStartsAt?.toISOString() ?? null,
      occurrenceEndsAt: result.window.occurrenceEndsAt?.toISOString() ?? null,
      ...(result.overlapsWith?.length ? { overlapsWith: result.overlapsWith.map((window) => ({ id: window.id, title: safeText(window.title, 200) })) } : {}),
    };
  };
  tool("create_maintenance_window", "Schedule maintenance, for example before a planned deploy. Covered monitors keep running but send no alerts, open no incidents and are left out of uptime. Scope: the whole project, services or monitors. Times are wall-clock in an IANA time zone. Never posts to a status page." + UNTRUSTED, windowWrite,
    {
      title: z.string().trim().min(1).max(200),
      description: z.string().trim().max(2000).nullish(),
      scope: z.enum(["project", "services", "monitors"]),
      serviceIds: z.array(idArg).max(500).default([]),
      monitorIds: z.array(idArg).max(500).default([]),
      recurrence: z.enum(["once", "daily", "weekly", "monthly"]).default("once"),
      timezone: z.string().trim().min(1).max(64),
      startsOn: z.string().describe("YYYY-MM-DD, local date of the first occurrence"),
      localStartTime: z.string().describe("HH:MM, local start time"),
      durationMinutes: z.number().int().min(5).max(10080),
      endsOn: z.string().nullish(),
      weekdays: z.array(z.number().int().min(0).max(6)).nullish().describe("Weekly: 0 = Sunday"),
      monthDay: z.number().int().nullish().describe("Monthly: 1-28, or -1 for the last day"),
    },
    async ({ serviceIds, monitorIds, ...input }) => windowOut(await createMaintenanceWindow(windowActor(), { ...input, targets: { serviceIds, monitorIds }, statusPages: [] }, "mcp") as never));
  tool("end_maintenance_window", "End an active maintenance window now. Alerts resume at once." + UNTRUSTED, windowWrite, { id: idArg },
    async ({ id }) => windowOut(await endMaintenanceWindow(windowActor(), id, "mcp")));
  tool("extend_maintenance_window", "Extend an active maintenance window by some minutes." + UNTRUSTED, windowWrite, { id: idArg, byMinutes: z.number().int().min(1).max(10080) },
    async ({ id, byMinutes }) => windowOut(await extendMaintenanceWindow(windowActor(), id, { byMinutes }, "mcp")));
  tool("cancel_maintenance_window", "Cancel a scheduled maintenance window, or the rest of a recurring one." + UNTRUSTED, windowWrite, { id: idArg },
    async ({ id }) => windowOut(await cancelMaintenanceWindow(windowActor(), id, "mcp")));
  tool("update_maintenance_window", "Edit a scheduled or recurring maintenance window: title, scope, targets or schedule. Pass only the fields to change; edits apply to future occurrences. An active one-off window cannot be rescheduled: end or extend it instead. Refused for a window on a status page." + UNTRUSTED, windowWrite,
    {
      id: idArg,
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().trim().max(2000).nullish(),
      scope: z.enum(["project", "services", "monitors"]).optional(),
      serviceIds: z.array(idArg).max(500).optional().describe("With scope services: replaces the targets"),
      monitorIds: z.array(idArg).max(500).optional().describe("With scope monitors: replaces the targets"),
      recurrence: z.enum(["once", "daily", "weekly", "monthly"]).optional(),
      timezone: z.string().trim().min(1).max(64).optional(),
      startsOn: z.string().optional().describe("YYYY-MM-DD"),
      localStartTime: z.string().optional().describe("HH:MM"),
      durationMinutes: z.number().int().min(5).max(10080).optional(),
      endsOn: z.string().nullish(),
      weekdays: z.array(z.number().int().min(0).max(6)).nullish(),
      monthDay: z.number().int().nullish(),
    },
    async ({ id, serviceIds, monitorIds, ...input }) => {
      if (serviceIds === undefined && monitorIds === undefined && Object.values(input).every((value) => value === undefined)) throw new McpToolFailure("invalid", "Pass at least one field to change");
      const targets = serviceIds || monitorIds ? { serviceIds: serviceIds ?? [], monitorIds: monitorIds ?? [] } : undefined;
      return windowOut(await updateMaintenanceWindow(windowActor(), id, { ...input, ...(targets ? { targets } : {}) }, "mcp"));
    });
  tool("delete_maintenance_window", "Delete a maintenance window that is not active. Needs permission to delete monitors. Refused while the window has an open status page post or is a repeating window still shown there: delete or cancel it in Supercheck instead." + UNTRUSTED,
    { resource: "monitor", action: "delete", scope: MCP_INCIDENTS_WRITE_SCOPE, destructive: true },
    { id: idArg },
    async ({ id }) => {
      const result = await deleteMaintenanceWindow(windowActor(), id, "mcp");
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return { id, deleted: true };
    });
  tool("update_incident_resources", "Add or remove the services and monitors an incident affects. Their next alerts join this incident." + UNTRUSTED, changing,
    {
      id: idArg,
      addServiceIds: z.array(idArg).max(50).default([]),
      addMonitorIds: z.array(idArg).max(50).default([]),
      removeServiceIds: z.array(idArg).max(50).default([]),
      removeMonitorIds: z.array(idArg).max(50).default([]),
    },
    async ({ id, addServiceIds, addMonitorIds, removeServiceIds, removeMonitorIds }) => {
      const limit = await checkSreIncidentUpdateRateLimit(ctx.userId, id);
      if (!limit.allowed) throw new McpToolFailure("rate_limited", "Too many incident updates. Try again shortly.");
      const result = await updateIncidentResources(windowActor(), id, {
        add: { serviceIds: addServiceIds, monitorIds: addMonitorIds },
        remove: { serviceIds: removeServiceIds, monitorIds: removeMonitorIds },
      });
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return { id, added: result.added, removed: result.removed };
    });
  tool("add_incident_note", "Add a note to an incident's timeline. It never posts to a public status page." + UNTRUSTED, notifying,
    { id: idArg, text: z.string().trim().min(1).max(MAX_INCIDENT_UPDATE_LENGTH) },
    ({ id, text }) => lifecycle(id, async () => {
      const result = await addIncidentUpdate(actor, id, text);
      return result.ok ? { ...result, changed: true } : result;
    }));
  tool("update_incident", "Change an incident's status, title, severity or primary service. Pass only the fields to change. To resolve, use resolve_incident." + UNTRUSTED, notifying,
    {
      id: idArg,
      status: z.enum(INCIDENT_EDITABLE_STATUSES).optional(),
      title: z.string().trim().min(1).max(500).optional(),
      severity: z.enum(INCIDENT_SEVERITIES).optional(),
      primaryServiceId: idArg.nullable().optional(),
    },
    async ({ id, ...fields }) => {
      const limit = await checkSreIncidentUpdateRateLimit(ctx.userId, id);
      if (!limit.allowed) throw new McpToolFailure("rate_limited", "Too many incident updates. Try again shortly.");
      if (Object.keys(fields).length === 0) throw new McpToolFailure("invalid", "Pass at least one field to change");
      const result = await editIncident(actor, { id, ...fields });
      if (!result.success) throw new McpToolFailure(result.notFound ? "not_found" : result.stale || result.conflict ? "conflict" : "invalid", result.error);
      return { incidentNumber: result.incident.incidentNumber, changed: result.changed !== false };
    });
  tool("save_incident_postmortem", "Save the post-mortem sections of a resolved incident. A section left out is saved empty, so pass every section you want to keep. Pass expectedUpdatedAt (the post-mortem updatedAt you read, null if there was none) to reject the save with a conflict when someone changed it since; without it the save overwrites." + UNTRUSTED, changing,
    { id: idArg, sections: postmortemSaveSectionsSchema, expectedUpdatedAt: expectedUpdatedAtSchema },
    async ({ id, sections, expectedUpdatedAt }) => {
      const limit = await checkSreIncidentUpdateRateLimit(ctx.userId, id);
      if (!limit.allowed) throw new McpToolFailure("rate_limited", "Too many incident updates. Try again shortly.");
      const result = await savePostmortem(actor, id, sections, expectedUpdatedAt);
      if (!result.ok) throw new McpToolFailure(result.code, result.error);
      return { id, saved: true };
    });
  tool("acknowledge_incident", "Acknowledge an incident. Claims it for you if it is unassigned. When the user has it already, or it is asking \"Still working on this?\", it means \"still on it\", which puts off paging again: only when the user says so. When someone else has it, nothing changes and acknowledgedBy names them. `stillOnIt` says that the answer counted, although `changed` is false. Pass the openingAt you read from get_incident as `opening` to be refused with a conflict when it opened again since." + UNTRUSTED, notifying, { id: idArg, opening: z.string().datetime().optional() },
    ({ id, opening }) => lifecycle(id, () => acknowledgeIncident(actor, id, undefined, opening)));
  tool("resolve_incident", "Resolve an incident with a resolution summary." + UNTRUSTED, notifying,
    { id: idArg, resolutionSummary: z.string().trim().min(1).max(MAX_RESOLUTION_SUMMARY_LENGTH) },
    ({ id, resolutionSummary }) => lifecycle(id, () => resolveIncident(actor, id, resolutionSummary)));

  const sre = { resource: "sre_incident", action: "investigate", scope: MCP_SRE_SCOPE } as const;
  // Each run overwrites incident fields (root-cause headline, status or triage pointer): destructive.
  const sreStart = { ...sre, destructive: true } as const;
  // Triage and investigation findings are sent to notification channels, and investigations can query live connectors.
  const sreNotifying = { ...sreStart, openWorld: true } as const;
  tool("triage_incident", "Start AI triage of an incident. " + POLL + UNTRUSTED, sreNotifying, { incidentId: idArg }, async ({ incidentId }) => {
    await startGate(ctx, "triage", incidentId);
    // The run row is taken now, so a second concurrent call is refused here (as REST does) instead of reporting a run that never starts.
    const input = { ...actor, incidentId };
    const started = await startSreIncidentTriage(input);
    if (!started.success) throw new McpToolFailure(startFailureCode(started.status), started.error);
    // Detached: triage can outlive the request.
    after(() => completeSreIncidentTriage(started, input).then((r) => {
      if (!r.success) logger.error({ incidentId, status: r.status }, "MCP triage did not complete");
    }, (error) => logger.error({ err: error, incidentId }, "MCP triage failed")));
    return { accepted: true, incidentId, investigationRunId: started.investigationRunId, next: POLL };
  });
  tool("investigate_incident", "Start a full AI investigation of an incident. Uses one investigation from the plan allowance, or overage once it is used up. Live connectors need the connector investigate permission. " + POLL + UNTRUSTED, sreNotifying,
    { incidentId: idArg, useLiveConnectors: z.boolean().default(false), guidance: investigationGuidanceSchema.nullish() },
    async ({ incidentId, useLiveConnectors, guidance }) => {
      await startGate(ctx, "investigate", incidentId, useLiveConnectors);
      const input = { ...actor, incidentId, enableLiveConnectors: useLiveConnectors, guidance };
      const started = await startSreIncidentInvestigation(input);
      if (!started.success) throw new McpToolFailure(startFailureCode(started.status), started.error);
      after(() => completeSreIncidentInvestigation(started.investigationRunId, started.incident, input).then((r) => {
        if (!r.success) logger.error({ incidentId, investigationRunId: started.investigationRunId, status: r.status }, "MCP investigation did not complete");
      }, (error) => logger.error({ err: error, incidentId, investigationRunId: started.investigationRunId }, "MCP investigation failed")));
      return { accepted: true, investigationRunId: started.investigationRunId, next: POLL };
    });
  tool("generate_incident_brief", "Generate an AI evidence brief for an incident. Needs a paid plan. Read the brief text from get_investigation (briefSummary) once the run completes. " + POLL + UNTRUSTED, sreStart, { incidentId: idArg }, async ({ incidentId }) => {
    await startGate(ctx, "brief", incidentId);
    const input = { ...actor, incidentId, generateBrief: generateEvidenceBrief };
    const started = await startSreEvidenceBrief(input);
    if (!started.success) throw new McpToolFailure(started.conflict ? "conflict" : "not_found", started.error);
    after(() => completeSreEvidenceBrief(started, input).then((r) => {
      if (!r.success) return logger.error({ incidentId }, "MCP evidence brief did not complete");
      revalidatePath("/incidents");
      revalidatePath(`/incidents/${incidentId}`);
    }, (error) => logger.error({ err: error, incidentId }, "MCP evidence brief failed")));
    return { accepted: true, incidentId, investigationRunId: started.run.id, next: POLL };
  });
}
