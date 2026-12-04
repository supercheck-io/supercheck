import { tool, type Tool } from "ai";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { registerMcpTools } from "@/lib/mcp/tools";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { createSreProjectStatusTools } from "./project-status-tools";

export type SreSupercheckReadToolScope = {
  userId: string;
  organizationId: string;
  projectId: string;
  role: string;
  orgPendingDeletion: boolean;
};

// Authoring help is for CLI users, and get_context describes MCP connection scopes: neither is a chat answer.
const EXCLUDED = new Set(["prepare_local_authoring", "get_context"]);

type Registered = {
  description?: string;
  inputSchema?: z.ZodRawShape;
  annotations?: { readOnlyHint?: boolean };
};
type Handler = (args: unknown) => Promise<{ structuredContent?: Record<string, unknown> }>;

// Keeps one tool call (e.g. a 500-event timeline) from filling the model's context or the org's token budget.
const MAX_RESULT_CHARS = 16_000;
function capResult(result: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(result).length <= MAX_RESULT_CHARS) return result;
  // Drop whole items from the end of the result's lists, so the model still gets valid, complete rows.
  const trimmed: Record<string, unknown> = { ...result };
  const lists = Object.keys(trimmed).filter((key) => Array.isArray(trimmed[key]));
  const shown: Record<string, number> = {};
  // First cut each list in proportion to the overflow, then drop single items until it fits.
  const ratio = MAX_RESULT_CHARS / JSON.stringify(result).length;
  for (const key of lists) {
    const items = trimmed[key] as unknown[];
    trimmed[key] = items.slice(0, Math.max(1, Math.floor(items.length * ratio)));
    if ((trimmed[key] as unknown[]).length < items.length) shown[key] = (trimmed[key] as unknown[]).length;
  }
  while (JSON.stringify(trimmed).length > MAX_RESULT_CHARS) {
    const longest = lists.filter((key) => (trimmed[key] as unknown[]).length > 1).sort((a, b) => (trimmed[b] as unknown[]).length - (trimmed[a] as unknown[]).length)[0];
    if (!longest) break;
    (trimmed[longest] as unknown[]).pop();
    shown[longest] = (trimmed[longest] as unknown[]).length;
  }
  if (JSON.stringify(trimmed).length <= MAX_RESULT_CHARS) {
    return {
      ...trimmed,
      truncated: true,
      note: `Only part of the result fits: ${Object.entries(shown).map(([key, count]) => `first ${count} of ${(result[key] as unknown[]).length} ${key}`).join(", ")}. Ask for fewer items or add a filter to see the rest.`,
    };
  }
  // shortcut: a single oversized field is cut mid-text; only reachable for timeline-sized payloads.
  return {
    truncated: true,
    note: "Result cut to its first 16,000 characters. Ask for fewer items (a smaller limit or a filter) to see all of it.",
    partialJson: JSON.stringify(result).slice(0, MAX_RESULT_CHARS),
  };
}

/**
 * Copilot reads Supercheck data (tests, jobs, runs, monitors, incidents, status pages, services, ...) through the
 * MCP server's read-only tools, so it gets the same project scoping, per-resource view permission, redaction and
 * audit log. Write tools are never offered: Copilot is read-only.
 */
export function createSreSupercheckReadTools(scope: SreSupercheckReadToolScope): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  const collector = {
    registerTool(name: string, config: Registered, handler: Handler) {
      if (config.annotations?.readOnlyHint !== true || EXCLUDED.has(name)) return;
      tools[name] = tool({
        description: config.description ?? name,
        inputSchema: z.object(config.inputSchema ?? {}),
        execute: async (args: unknown) => capResult((await handler(args)).structuredContent ?? {}),
      });
    },
  };
  registerMcpTools(collector as unknown as McpServer, {
    ...scope,
    clientId: "copilot",
    scopes: ["mcp:read"],
  });
  return tools;
}

export const COPILOT_PROJECT_DATA_RULE =
  "For questions about this Supercheck project itself (tests, jobs, runs, monitors, incidents, status pages, services, maintenance windows, investigations, requirements, notification channels), call the Supercheck tools (list_*, get_*) and answer from their output; for which monitors are not up, call listMonitorStatus. Use the tools' filters instead of paging: list_runs status with since/until for a time window, list_monitors search for a monitor by name, list_incidents number for an incident such as INC-12. Never state a count, name, status or time you did not read from a tool. If a tool answers forbidden, say the user's role cannot view that.";

/** The current time, so "last 24 hours" becomes a since filter. Minutes only, to keep the prompt stable within a minute. */
export const copilotTimeRule = (now = new Date()) =>
  `The current time is ${now.toISOString().slice(0, 16)}Z (UTC).`;

/** Web chat only: the CLI prints replies as plain text, where a relative link is dead. */
export const COPILOT_PROJECT_LINK_RULE =
  "When you name an item you read, link it as a relative markdown link: /monitors/<id>, /playground/<id> (tests), /runs/<id>, /jobs/<id>, /incidents/<id>, /status-pages/<id>, /services/<id>, /requirements/<id>.";

/** Every Supercheck read tool Copilot gets, for the caller's project and role. */
export function createSreCopilotProjectTools(context: {
  userId: string;
  organizationId: string;
  orgPendingDeletion: boolean;
  project: { id: string; userRole: string };
}): Record<string, Tool> {
  return {
    ...createSreSupercheckReadTools({
      userId: context.userId,
      organizationId: context.organizationId,
      projectId: context.project.id,
      role: context.project.userRole,
      orgPendingDeletion: context.orgPendingDeletion,
    }),
    ...createSreProjectStatusTools({
      organizationId: context.organizationId,
      projectId: context.project.id,
      canViewMonitors: checkPermissionWithContext("monitor", "view", context),
    }),
  };
}
