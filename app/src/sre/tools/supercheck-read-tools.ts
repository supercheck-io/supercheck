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
  const size = JSON.stringify(result).length;
  if (size <= MAX_RESULT_CHARS) return result;
  // Drop whole items from the result's top-level lists, so the model still gets valid, complete rows.
  const trimmed: Record<string, unknown> = { ...result };
  const lists = Object.keys(trimmed).filter((key) => Array.isArray(trimmed[key]));
  // A timeline is oldest first; its newest events matter most, so keep its end.
  const keepEnd = (key: string) => key === "events";
  const cut = (key: string, count: number) => {
    const items = result[key] as unknown[];
    trimmed[key] = keepEnd(key) ? items.slice(items.length - count) : items.slice(0, count);
  };
  // First cut each list in proportion to the room left for lists, then drop single items until it fits.
  const listChars = lists.reduce((sum, key) => sum + JSON.stringify(result[key]).length, 0);
  const ratio = Math.max(0, MAX_RESULT_CHARS - (size - listChars)) / Math.max(1, listChars);
  for (const key of lists) cut(key, Math.max(1, Math.floor((result[key] as unknown[]).length * ratio)));
  while (JSON.stringify(trimmed).length > MAX_RESULT_CHARS) {
    const longest = lists.filter((key) => (trimmed[key] as unknown[]).length > 1).sort((a, b) => (trimmed[b] as unknown[]).length - (trimmed[a] as unknown[]).length)[0];
    if (!longest) break;
    cut(longest, (trimmed[longest] as unknown[]).length - 1);
  }
  const shortened = lists.filter((key) => (trimmed[key] as unknown[]).length < (result[key] as unknown[]).length);
  if (shortened.length > 0 && JSON.stringify(trimmed).length <= MAX_RESULT_CHARS) {
    // A paged list's cursor must point at the last row kept, or the next page would skip the dropped rows.
    if (typeof result.nextCursor === "string" || result.nextCursor === null) {
      const pagedList = shortened.find((key) => !keepEnd(key));
      const last = pagedList ? (trimmed[pagedList] as Array<{ id?: unknown }>).at(-1) : undefined;
      if (typeof last?.id === "string") trimmed.nextCursor = last.id;
      // No id to page from: drop the cursor rather than hand on one that skips the rows cut here.
      else if (pagedList) delete trimmed.nextCursor;
    }
    const parts = shortened.map((key) => `${keepEnd(key) ? "newest" : "first"} ${(trimmed[key] as unknown[]).length} of ${(result[key] as unknown[]).length} ${key}`);
    return {
      ...trimmed,
      truncated: true,
      note: `Only part of the result fits: ${parts.join(", ")}.${typeof trimmed.nextCursor === "string" ? " Pass nextCursor for the next rows, or add a filter." : shortened.some(keepEnd) ? " Older events were left out." : " Add a filter to narrow it."}`,
    };
  }
  // shortcut: nested lists or one huge field are cut mid-text; give those tools their own paging if it matters.
  return {
    truncated: true,
    note: "Result cut to its first 16,000 characters.",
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
  "For questions about this Supercheck project itself (tests, jobs, runs, monitors, incidents, status pages, services, maintenance windows, investigations, requirements, notification channels), call the Supercheck tools (list_*, get_*) and answer from their output; for which monitors are not up, call listMonitorStatus. Use the tools' filters instead of paging: list_runs status with since/until for a time window, list_monitors search for a monitor by name, list_incidents number for an incident only when the user wrote its number (#12, INC-12, incident 12), list_incidents search for an incident by its title (digits inside a title, as in qa28-deploy, are not a number), and list_incidents status open (one call) for every unresolved incident. list_maintenance_windows without state returns every window (active, scheduled and past): pass state only when the user asks for one of those. Never state a count, name, status or time you did not read from a tool. If a tool answers forbidden, say the user's role cannot view that.";

/** The current time, so "last 24 hours" becomes a since filter. Minutes only, to keep the prompt stable within a minute. */
export const copilotTimeRule = (now = new Date()) =>
  `The current time is ${now.toISOString().slice(0, 16)}:00Z (UTC).`;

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
