import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { tool, type Tool } from "ai";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { maintenanceWindows, member, monitors, sreChatMessages, sreCopilotActions, sreIncidents, sreServices, user, type SreCopilotActionStatus } from "@/db/schema";
import { MCP_INCIDENTS_WRITE_SCOPE, MCP_READ_SCOPE } from "@/lib/mcp/config";
import { registerMcpTools } from "@/lib/mcp/tools";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { PROPOSE_TOOL_PREFIX, REPLACED_ACTION_OUTCOME } from "@/lib/sre/chat-action-ids";
import { isAssignableUser } from "@/lib/sre/incident-lifecycle";
import { occurrenceAtOrAfter } from "@/lib/maintenance/occurrence";
import { PAST_START, scopeTargetsError, startsInPast, windowState } from "@/lib/maintenance/windows";
import { isSreMessageSuperseded } from "@/sre/lib/session-store";
import { db } from "@/utils/db";

/** A proposal waits this long for the user's decision; after that it can no longer run. */
export const COPILOT_ACTION_TTL_MS = 10 * 60 * 1000;
/** Proposals one user may have waiting at once, so a looping model cannot pile up cards. */
const MAX_PENDING_PER_USER = 3;
const STUCK_AFTER_MS = 5 * 60 * 1000;
const RESOLUTION_SHOWN = 500;

export type CopilotActionContext = {
  userId: string;
  organizationId: string;
  orgPendingDeletion: boolean;
  project: { id: string; userRole: string };
};

/** What the approval card shows. Built from the database, never from model text. */
export type CopilotActionPreview = {
  /** "Acknowledge #12: Checkout latency high" */
  title: string;
  /** Plain consequences, one per line: "Assigns it to you". */
  effects: string[];
  /** The button: "Acknowledge". */
  confirmLabel: string;
  /** Where the changed item lives in the app. */
  href?: string;
};

export type CopilotActionView = {
  id: string;
  tool: string;
  /** "unknown": it started but never reported back, so it may or may not have run. */
  status: SreCopilotActionStatus | "unknown";
  preview: CopilotActionPreview;
  /** After a decision: a short outcome line. */
  outcome?: string;
  expiresAt: string;
};

type Gate = { resource: "sre_incident" | "monitor"; action: "update" };
const incidentGate: Gate = { resource: "sre_incident", action: "update" };
const windowGate: Gate = { resource: "monitor", action: "update" };
const id = z.string().guid();

/** The MCP write tools Copilot may propose, with the arguments the model supplies. Anything else is never offered. */
export const COPILOT_ACTIONS = {
  acknowledge_incident: {
    gate: incidentGate,
    description: "Propose acknowledging an incident (claims it for the user if unassigned).",
    input: z.object({ id }),
  },
  assign_incident: {
    gate: incidentGate,
    description: "Propose assigning an incident to a person, or setting its commander. assigneeUserId null unassigns.",
    input: z.object({ id, assigneeUserId: id.nullable(), role: z.enum(["assignee", "commander"]).default("assignee") }),
  },
  resolve_incident: {
    gate: incidentGate,
    description: "Propose resolving an incident with a resolution summary the user can read before confirming.",
    // No longer than the card shows in full, so nothing is written that the user did not see.
    input: z.object({ id, resolutionSummary: z.string().trim().min(1).max(RESOLUTION_SHOWN) }),
  },
  create_maintenance_window: {
    gate: windowGate,
    description:
      "Propose a one-off maintenance window: covered monitors keep running but send no alerts. Times are wall-clock in an IANA time zone; ask the user for the zone if you do not know it. Never posts to a status page.",
    input: z.object({
      title: z.string().trim().min(1).max(200),
      scope: z.enum(["project", "services", "monitors"]),
      serviceIds: z.array(id).max(50).default([]),
      monitorIds: z.array(id).max(50).default([]),
      timezone: z.string().trim().min(1).max(64),
      startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value), "Use a real YYYY-MM-DD date").describe("YYYY-MM-DD local date"),
      localStartTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM").describe("HH:MM local time"),
      durationMinutes: z.number().int().min(5).max(10080),
    }),
  },
  end_maintenance_window: {
    gate: windowGate,
    description: "Propose ending an active maintenance window now (alerts resume at once).",
    input: z.object({ id }),
  },
  extend_maintenance_window: {
    gate: windowGate,
    description: "Propose extending an active maintenance window by some minutes.",
    input: z.object({ id, byMinutes: z.number().int().min(1).max(10080) }),
  },
  cancel_maintenance_window: {
    gate: windowGate,
    description: "Propose cancelling a scheduled maintenance window, or the rest of a recurring one.",
    input: z.object({ id }),
  },
} as const;
export type CopilotActionTool = keyof typeof COPILOT_ACTIONS;
export const isCopilotActionTool = (name: string): name is CopilotActionTool => Object.hasOwn(COPILOT_ACTIONS, name);

export class CopilotActionError extends Error {
  constructor(readonly code: "forbidden" | "not_found" | "invalid" | "too_many" | "conflict", message: string) {
    super(message);
  }
}

const clip = (text: string | null | undefined, max = 120) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

async function incidentFor(context: CopilotActionContext, incidentId: string) {
  const [row] = await db
    .select({ number: sreIncidents.incidentNumber, title: sreIncidents.title, status: sreIncidents.status, severity: sreIncidents.severity, createdAt: sreIncidents.createdAt, reopenedAt: sreIncidents.reopenedAt })
    .from(sreIncidents)
    .where(and(eq(sreIncidents.id, incidentId), eq(sreIncidents.organizationId, context.organizationId), eq(sreIncidents.projectId, context.project.id)))
    .limit(1);
  if (!row) throw new CopilotActionError("not_found", "That incident is not in this project.");
  return row;
}

async function windowFor(context: CopilotActionContext, windowId: string) {
  const [row] = await db
    .select({
      title: maintenanceWindows.title,
      recurrence: maintenanceWindows.recurrence,
      cancelledAt: maintenanceWindows.cancelledAt,
      completedAt: maintenanceWindows.completedAt,
      occurrenceStartsAt: maintenanceWindows.occurrenceStartsAt,
      occurrenceEndsAt: maintenanceWindows.occurrenceEndsAt,
    })
    .from(maintenanceWindows)
    .where(and(eq(maintenanceWindows.id, windowId), eq(maintenanceWindows.organizationId, context.organizationId), eq(maintenanceWindows.projectId, context.project.id)))
    .limit(1);
  if (!row) throw new CopilotActionError("not_found", "That maintenance window is not in this project.");
  return row;
}

async function namesOf(table: typeof monitors | typeof sreServices, ids: string[], context: CopilotActionContext) {
  if (!ids.length) return [];
  const rows = await db
    .select({ id: table.id, name: table.name })
    .from(table)
    .where(and(inArray(table.id, ids), eq(table.projectId, context.project.id)));
  if (rows.length !== new Set(ids).size) throw new CopilotActionError("not_found", "Some of those monitors or services are not in this project.");
  return rows.map((row) => clip(row.name, 80));
}

/** Builds the card from the database, and refuses ids outside the caller's project. Acknowledging and resolving get the `opening` they are for added to `args`. */
async function buildPreview(context: CopilotActionContext, tool: CopilotActionTool, args: Record<string, unknown>): Promise<CopilotActionPreview> {
  switch (tool) {
    case "acknowledge_incident":
    case "assign_incident":
    case "resolve_incident": {
      const incident = await incidentFor(context, args.id as string);
      const label = `#${incident.number}: ${clip(incident.title)}`;
      const href = `/incidents/${args.id as string}`;
      // The same state rule the action applies, so a card that can only fail or do nothing is never shown.
      if (incident.status === "resolved") {
        throw new CopilotActionError("invalid", tool === "assign_incident" ? "This incident is resolved. Reopen it before changing its assignee or commander." : "This incident is already resolved.");
      }
      // It may open again before the user confirms, and nobody has seen that outage.
      if (tool !== "assign_incident") args.opening = (incident.reopenedAt ?? incident.createdAt).toISOString();
      if (tool === "acknowledge_incident") {
        return { title: `Acknowledge ${label}`, effects: [`${incident.severity} · ${incident.status.replace(/_/g, " ")}`, "Assigns it to you if no one has it"], confirmLabel: "Acknowledge", href };
      }
      if (tool === "resolve_incident") {
        return { title: `Resolve ${label}`, effects: [`Resolution: ${args.resolutionSummary as string}`, "Sends the project's resolved notifications"], confirmLabel: "Resolve", href };
      }
      const assignee = args.assigneeUserId as string | null;
      let who = "no one";
      if (assignee) {
        // Only people in this organization: an id from elsewhere must not reveal a name on the card.
        const [person] = await db
          .select({ name: user.name, email: user.email })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(and(eq(member.userId, assignee), eq(member.organizationId, context.organizationId)))
          .limit(1);
        if (!person) throw new CopilotActionError("not_found", "That person was not found.");
        // The same rule the confirm step applies, so the card never names someone it cannot assign.
        if (!(await isAssignableUser(context.organizationId, context.project.id, assignee))) {
          throw new CopilotActionError("invalid", `${args.role === "commander" ? "Commander" : "Assignee"} must be an editor or admin of this project`);
        }
        who = clip(person.name || person.email, 160);
      }
      const role = args.role === "commander" ? "commander" : "assignee";
      return { title: `Set ${role} of ${label}`, effects: [assignee ? `${role === "commander" ? "Commander" : "Assignee"}: ${who}` : `Removes the ${role}`], confirmLabel: assignee ? "Assign" : "Unassign", href };
    }
    case "create_maintenance_window": {
      try {
        new Intl.DateTimeFormat("en", { timeZone: args.timezone as string });
      } catch {
        throw new CopilotActionError("invalid", "That time zone is not valid; use an IANA name such as Europe/Berlin.");
      }
      // The same rules the action applies, so a card that can only fail is never shown.
      const now = new Date();
      const start = { recurrence: "once" as const, timezone: args.timezone as string, startsOn: args.startsOn as string, localStartTime: args.localStartTime as string, durationMinutes: args.durationMinutes as number };
      if (startsInPast("once", occurrenceAtOrAfter(start, now), now)) throw new CopilotActionError("invalid", PAST_START);
      const scopeError = scopeTargetsError(args.scope as "project" | "services" | "monitors", { serviceIds: args.serviceIds as string[], monitorIds: args.monitorIds as string[] });
      if (scopeError) throw new CopilotActionError("invalid", scopeError);
      const targets =
        args.scope === "monitors"
          ? await namesOf(monitors, args.monitorIds as string[], context)
          : args.scope === "services"
            ? await namesOf(sreServices, args.serviceIds as string[], context)
            : [];
      if (args.scope !== "project" && targets.length === 0) throw new CopilotActionError("invalid", "Name at least one monitor or service to cover.");
      const covers = args.scope === "project" ? "Covers every monitor in this project" : `Covers ${targets.length} ${args.scope}: ${targets.slice(0, 5).join(", ")}${targets.length > 5 ? ` and ${targets.length - 5} more` : ""}`;
      return {
        title: `Schedule maintenance: ${clip(args.title as string, 100)}`,
        effects: [covers, `${args.startsOn as string} ${args.localStartTime as string} (${args.timezone as string}) for ${args.durationMinutes as number} minutes`, "Alerts and incidents are paused for covered monitors; nothing is posted to a status page"],
        confirmLabel: "Schedule",
        href: "/monitors?tab=maintenance",
      };
    }
    case "end_maintenance_window":
    case "extend_maintenance_window":
    case "cancel_maintenance_window": {
      const window = await windowFor(context, args.id as string);
      const name = clip(window.title, 100);
      // The same state rules the action applies, so a card that can only fail is never shown.
      const state = windowState(window);
      if ((tool === "end_maintenance_window" || tool === "extend_maintenance_window") && state !== "active") {
        throw new CopilotActionError("invalid", `Only an active window can be ${tool === "end_maintenance_window" ? "ended" : "extended"}; this one is ${state}.${state === "scheduled" && window.recurrence === "once" ? " Cancel it and schedule a new one to change its time." : ""}`);
      }
      if (tool === "cancel_maintenance_window") {
        if (state === "completed" || state === "cancelled") throw new CopilotActionError("invalid", "This window is already over.");
        if (state === "active" && window.recurrence === "once") throw new CopilotActionError("invalid", "This window is running now: end it instead of cancelling it.");
      }
      if (tool === "end_maintenance_window") return { title: `End maintenance: ${name}`, effects: ["Alerts resume at once"], confirmLabel: "End now", href: "/monitors?tab=maintenance" };
      if (tool === "extend_maintenance_window") return { title: `Extend maintenance: ${name}`, effects: [`Adds ${args.byMinutes as number} minutes`], confirmLabel: "Extend", href: "/monitors?tab=maintenance" };
      return { title: `Cancel maintenance: ${name}`, effects: ["The window will not start, or a recurring one stops"], confirmLabel: "Cancel window", href: "/monitors?tab=maintenance" };
    }
  }
}

/** Records a proposal after the same role check the action itself needs. Never runs anything. */
export async function proposeCopilotAction(context: CopilotActionContext, conversationId: string, tool: CopilotActionTool, rawArgs: unknown) {
  const definition = COPILOT_ACTIONS[tool];
  if (!checkPermissionWithContext(definition.gate.resource, definition.gate.action, context)) {
    throw new CopilotActionError("forbidden", "Your role cannot do this in this project.");
  }
  const parsed = definition.input.safeParse(rawArgs);
  if (!parsed.success) throw new CopilotActionError("invalid", parsed.error.issues[0]?.message ?? "Invalid action");
  const args = parsed.data as Record<string, unknown>;
  const preview = await buildPreview(context, tool, args);
  const now = new Date();
  // One user's proposals in this project are counted and inserted under a lock: parallel tool calls in one step cannot pass
  // the cap together. Per project, because the waiting cards are only reachable from that project's chat history.
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`copilot-actions:${context.userId}:${context.project.id}`}))`);
    const [{ waiting }] = await tx
      .select({ waiting: sql<number>`count(*)::int` })
      .from(sreCopilotActions)
      .where(and(eq(sreCopilotActions.userId, context.userId), eq(sreCopilotActions.projectId, context.project.id), eq(sreCopilotActions.status, "pending"), gt(sreCopilotActions.expiresAt, now)));
    if (waiting >= MAX_PENDING_PER_USER) throw new CopilotActionError("too_many", "Too many actions are waiting for confirmation. Confirm or cancel the waiting cards first (they are in this chat or earlier ones under History), or wait 10 minutes for them to expire.");
    const [inserted] = await tx
    .insert(sreCopilotActions)
    .values({
      organizationId: context.organizationId,
      projectId: context.project.id,
      userId: context.userId,
      conversationId,
      tool,
      args,
      preview,
      expiresAt: new Date(now.getTime() + COPILOT_ACTION_TTL_MS),
    })
    .returning({ id: sreCopilotActions.id });
    return inserted;
  });
  return { actionId: row.id, preview };
}

type Row = typeof sreCopilotActions.$inferSelect;
function toView(row: Row, now = new Date()): CopilotActionView {
  // A process that died mid-run leaves "executing"; after a few minutes report it failed instead of spinning forever.
  const stuck = row.status === "executing" && (row.decidedAt?.getTime() ?? 0) < now.getTime() - STUCK_AFTER_MS;
  const status: CopilotActionView["status"] = row.status === "pending" && row.expiresAt <= now ? "expired" : stuck ? "unknown" : row.status;
  const outcome =
    typeof row.result?.outcome === "string"
      ? row.result.outcome
      : stuck
        ? "This action never reported back, so it may or may not have run. Check the item before trying again."
        : status === "expired"
          ? "This proposal expired. Nothing was changed. Ask Copilot again."
          : undefined;
  return { id: row.id, tool: row.tool, status, preview: row.preview as CopilotActionPreview, ...(outcome ? { outcome } : {}), expiresAt: row.expiresAt.toISOString() };
}

const ownRow = (context: CopilotActionContext, actionId: string) =>
  and(
    eq(sreCopilotActions.id, actionId),
    eq(sreCopilotActions.userId, context.userId),
    eq(sreCopilotActions.organizationId, context.organizationId),
    eq(sreCopilotActions.projectId, context.project.id),
  );

/** Cancels the caller's waiting proposals among these ids (a regenerated reply replaces their cards); returns those it cancelled. */
export async function cancelPendingCopilotActions(context: CopilotActionContext, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const cancelled = await db
    .update(sreCopilotActions)
    .set({ status: "cancelled", decidedAt: new Date(), result: { outcome: REPLACED_ACTION_OUTCOME } })
    .where(
      and(
        inArray(sreCopilotActions.id, ids),
        eq(sreCopilotActions.userId, context.userId),
        eq(sreCopilotActions.organizationId, context.organizationId),
        eq(sreCopilotActions.projectId, context.project.id),
        eq(sreCopilotActions.status, "pending"),
      ),
    )
    .returning({ id: sreCopilotActions.id });
  return cancelled.map((row) => row.id);
}

/**
 * Undoes `cancelPendingCopilotActions` when the regeneration produced nothing and the earlier reply stays. Pass only the
 * ids it returned, so a proposal the user declined stays declined. One past its expiry reads as expired again.
 * Does nothing when another tab's regeneration replaced the reply meanwhile. The reply's row is locked, so one being
 * saved right now is waited for, and one saved later cancels the proposals again (see appendSreMessage).
 */
export async function restoreCancelledCopilotActions(context: CopilotActionContext, ids: string[], replyId: string) {
  if (!ids.length) return;
  await db.transaction(async (tx) => {
    const [reply] = await tx
      .select({ attachments: sreChatMessages.attachments })
      .from(sreChatMessages)
      .where(eq(sreChatMessages.id, replyId))
      .for("update");
    if (!reply || isSreMessageSuperseded(reply)) return;
    await tx
      .update(sreCopilotActions)
      .set({ status: "pending", decidedAt: null, result: null })
      .where(
        and(
          inArray(sreCopilotActions.id, ids),
          eq(sreCopilotActions.userId, context.userId),
          eq(sreCopilotActions.organizationId, context.organizationId),
          eq(sreCopilotActions.projectId, context.project.id),
          eq(sreCopilotActions.status, "cancelled"),
        ),
      );
  });
}

/** The caller's own action in the current project, or null. */
export async function getCopilotAction(context: CopilotActionContext, actionId: string): Promise<CopilotActionView | null> {
  const [row] = await db.select().from(sreCopilotActions).where(ownRow(context, actionId)).limit(1);
  return row ? toView(row) : null;
}

/** A card that does not say which outage it is about, or a resolve about an earlier one. Acknowledging checks that itself. */
async function isOutdated(context: CopilotActionContext, tool: CopilotActionTool, args: Record<string, unknown>) {
  if (tool !== "acknowledge_incident" && tool !== "resolve_incident") return false;
  if (!args.opening || tool === "acknowledge_incident") return !args.opening;
  const incident = await incidentFor(context, args.id as string);
  return (incident.reopenedAt ?? incident.createdAt).toISOString() !== args.opening;
}

/** Runs a confirmed action through the MCP server's own handler, with the write scope this one action needs. */
async function runThroughMcp(context: CopilotActionContext, tool: CopilotActionTool, args: Record<string, unknown>) {
  type Handler = (args: unknown) => Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }>;
  let handler: Handler | undefined;
  let schema: z.ZodObject | undefined;
  const collector = {
    registerTool(name: string, config: { inputSchema: z.ZodObject }, registered: Handler) {
      if (name !== tool) return;
      handler = registered;
      schema = config.inputSchema;
    },
  };
  registerMcpTools(collector as unknown as McpServer, {
    userId: context.userId,
    organizationId: context.organizationId,
    projectId: context.project.id,
    role: context.project.userRole,
    orgPendingDeletion: context.orgPendingDeletion,
    clientId: "copilot",
    scopes: [MCP_READ_SCOPE, MCP_INCIDENTS_WRITE_SCOPE],
  });
  if (!handler || !schema) throw new Error(`MCP tool ${tool} is not registered`);
  const mcpArgs =
    tool === "create_maintenance_window"
      ? { ...args, recurrence: "once", description: null }
      : tool === "resolve_incident"
        ? { id: args.id, resolutionSummary: args.resolutionSummary }
        : args;
  // McpServer validates arguments before calling a handler; do the same, so MCP limits and defaults apply.
  const parsed = schema.safeParse(mcpArgs);
  if (!parsed.success) return { isError: true, structuredContent: { message: parsed.error.issues[0]?.message ?? "Invalid action" } };
  return handler(parsed.data);
}

const DONE: Record<CopilotActionTool, string> = {
  acknowledge_incident: "Acknowledged",
  assign_incident: "Updated",
  resolve_incident: "Resolved",
  create_maintenance_window: "Scheduled",
  end_maintenance_window: "Ended",
  extend_maintenance_window: "Extended",
  cancel_maintenance_window: "Cancelled",
};

/** Someone else was first: the incident already was in the asked state, so this action did nothing. */
const UNCHANGED: Partial<Record<CopilotActionTool, string>> = {
  acknowledge_incident: "Already acknowledged. Nothing was changed.",
  assign_incident: "Already set that way. Nothing was changed.",
  resolve_incident: "Already resolved. Nothing was changed, and your summary was not saved.",
};

/**
 * The user's decision on their own pending action. Confirm flips pending to executing in one update, so a double
 * click or a second tab cannot run it twice, then runs it with the caller's current role.
 */
export async function decideCopilotAction(context: CopilotActionContext, actionId: string, decision: "confirm" | "cancel"): Promise<CopilotActionView> {
  const now = new Date();
  if (decision === "cancel") {
    const [row] = await db
      .update(sreCopilotActions)
      .set({ status: "cancelled", decidedAt: now, result: { outcome: "Cancelled. Nothing was changed." } })
      .where(and(ownRow(context, actionId), eq(sreCopilotActions.status, "pending")))
      .returning();
    if (row) return toView(row, now);
  } else {
    const [claimed] = await db
      .update(sreCopilotActions)
      .set({ status: "executing", decidedAt: now })
      .where(and(ownRow(context, actionId), eq(sreCopilotActions.status, "pending"), gt(sreCopilotActions.expiresAt, now)))
      .returning();
    if (claimed) {
      const tool = claimed.tool as CopilotActionTool;
      let status: SreCopilotActionStatus = "failed";
      let outcome = "The action could not be completed.";
      let unchanged = false;
      try {
        if (!isCopilotActionTool(tool)) throw new Error("unknown tool");
        const result = (await isOutdated(context, tool, claimed.args))
          ? { isError: true, structuredContent: { message: "This changed. Nothing was done. Ask Copilot again." } }
          : await runThroughMcp(context, tool, claimed.args);
        const content = result.structuredContent ?? {};
        if (result.isError) {
          // The MCP error messages are written for users (forbidden, rate limited, not found, invalid schedule).
          outcome = typeof content.message === "string" ? clip(content.message, 300) : outcome;
        } else {
          status = "succeeded";
          unchanged = content.changed === false && !content.stillOnIt;
          const overlaps = Array.isArray(content.overlapsWith) ? content.overlapsWith.length : 0;
          outcome = content.stillOnIt ? "You are still on it. Nobody is paged again for now." : (unchanged && (typeof content.acknowledgedBy === "string" ? `Already acknowledged by ${clip(content.acknowledgedBy, 100)}. Nothing was changed.` : UNCHANGED[tool])) || `${DONE[tool]}.${overlaps ? ` It overlaps ${overlaps} other maintenance window${overlaps === 1 ? "" : "s"}.` : ""}`;
        }
      } catch (error) {
        console.error("Copilot action failed", tool, error instanceof Error ? error.name : "error");
      }
      const [row] = await db
        .update(sreCopilotActions)
        .set({ status, result: { outcome, ...(unchanged ? { unchanged } : {}) } })
        .where(eq(sreCopilotActions.id, claimed.id))
        .returning();
      // Its chat was deleted while the action ran, and the action went with it.
      if (!row) throw new CopilotActionError("not_found", "That action was not found.");
      return toView(row, now);
    }
  }
  const [current] = await db.select().from(sreCopilotActions).where(ownRow(context, actionId)).limit(1);
  if (!current) throw new CopilotActionError("not_found", "That action was not found.");
  if (current.status === "pending" && current.expiresAt <= now) {
    await db.update(sreCopilotActions).set({ status: "expired" }).where(and(eq(sreCopilotActions.id, current.id), eq(sreCopilotActions.status, "pending"), lte(sreCopilotActions.expiresAt, now)));
  }
  throw new CopilotActionError("conflict", toView(current, now).status === "expired" ? "This action expired. Ask Copilot again." : "This action was already decided.");
}

/** The latest decisions in a chat, for the model's next turn: it must not claim an action ran unless it did. */
export async function recentCopilotActionOutcomes(conversationId: string, userId: string, limit = 5): Promise<string[]> {
  const rows = await db
    .select()
    .from(sreCopilotActions)
    .where(and(eq(sreCopilotActions.conversationId, conversationId), eq(sreCopilotActions.userId, userId)))
    .orderBy(desc(sreCopilotActions.createdAt))
    .limit(limit);
  // Tool, target id and status only: titles and messages can carry text from alerts, and this goes into the prompt.
  return rows.map((row) => {
    const target = typeof row.args.id === "string" ? ` ${row.args.id}` : "";
    return `${row.tool}${target}: ${row.result?.unchanged === true ? "changed nothing, it was already done" : toView(row).status}`;
  });
}

/**
 * The model's side: propose_* tools that only record a proposal and return the card's text. The change runs when the
 * user confirms the card (POST /api/sre/chat/actions/[id]). Web chat only; the CLI chat never gets these.
 */
/** Whether this role may make any change Copilot can propose; the same check that picks the propose tools. */
export function hasCopilotActions(context: CopilotActionContext): boolean {
  return Object.values(COPILOT_ACTIONS).some((definition) => checkPermissionWithContext(definition.gate.resource, definition.gate.action, context));
}

export function createSreCopilotActionTools(context: CopilotActionContext, conversationId: string): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  for (const [name, definition] of Object.entries(COPILOT_ACTIONS) as [CopilotActionTool, (typeof COPILOT_ACTIONS)[CopilotActionTool]][]) {
    if (!checkPermissionWithContext(definition.gate.resource, definition.gate.action, context)) continue;
    tools[`${PROPOSE_TOOL_PREFIX}${name}`] = tool({
      description: `${definition.description} Only proposes it: the user sees a confirmation card and nothing changes until they confirm. Use ids from Supercheck tool results, never guessed ones.`,
      inputSchema: definition.input,
      execute: async (args: unknown) => {
        try {
          const { actionId, preview } = await proposeCopilotAction(context, conversationId, name, args);
          return { actionId, status: "awaiting_confirmation", title: preview.title, note: "Shown to the user as a card with Confirm and Cancel. Nothing has changed yet: tell the user to review and confirm it; never say it is done." };
        } catch (error) {
          if (error instanceof CopilotActionError) return { code: error.code, message: error.message };
          throw error;
        }
      },
    });
  }
  return tools;
}

export const COPILOT_ACTIONS_RULE =
  "You can propose changes with the propose_* tools (acknowledge, assign or resolve an incident; schedule, end, extend or cancel maintenance). A proposal only shows the user a confirmation card; nothing changes until they confirm it. Propose only what the user asked for, one action per request, with ids read from Supercheck tools. Never say an action was done unless a later message lists it as succeeded.";
