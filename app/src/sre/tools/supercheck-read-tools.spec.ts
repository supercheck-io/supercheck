/** @jest-environment node */

const mockRegistered: { name: string; readOnly: boolean; handler: jest.Mock }[] = [];
let mockContext: Record<string, unknown> | undefined;
jest.mock("@/lib/mcp/tools", () => ({
  registerMcpTools: (server: { registerTool: (...args: unknown[]) => void }, ctx: Record<string, unknown>) => {
    mockContext = ctx;
    for (const entry of mockRegistered) {
      server.registerTool(entry.name, { description: entry.name, inputSchema: mockSchema, annotations: { readOnlyHint: entry.readOnly } }, entry.handler);
    }
  },
}));
const mockSchema = jest.requireActual<typeof import("zod")>("zod").z.strictObject({});
const mockCheck = jest.fn(() => true);
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => mockCheck() }));
jest.mock("./project-status-tools", () => ({
  createSreProjectStatusTools: ({ canViewMonitors }: { canViewMonitors: boolean }) => (canViewMonitors ? { listMonitorStatus: {} } : {}),
}));

import { z } from "zod";
import { copilotTimeRule, createSreCopilotProjectTools } from "./supercheck-read-tools";

const context = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "project_viewer" } };

describe("Copilot Supercheck read tools", () => {
  beforeEach(() => {
    mockRegistered.length = 0;
    mockCheck.mockReturnValue(true);
  });

  it("offers only read-only MCP tools, never writes or CLI authoring help, scoped to the caller", () => {
    mockRegistered.push(
      { name: "list_runs", readOnly: true, handler: jest.fn() },
      { name: "resolve_incident", readOnly: false, handler: jest.fn() },
      { name: "prepare_local_authoring", readOnly: true, handler: jest.fn() },
    );
    expect(Object.keys(createSreCopilotProjectTools(context)).sort()).toEqual(["listMonitorStatus", "list_runs"]);
    expect(mockContext).toEqual({ userId: "u", organizationId: "o", projectId: "p", role: "project_viewer", orgPendingDeletion: false, clientId: "copilot", scopes: ["mcp:read"] });
  });

  it("returns the MCP tool's structured result, including a forbidden answer", async () => {
    const handler = jest.fn().mockResolvedValue({ structuredContent: { code: "forbidden", message: "You cannot view this resource" }, isError: true });
    mockRegistered.push({ name: "list_runs", readOnly: true, handler });
    const tools = createSreCopilotProjectTools(context);
    const result = await tools.list_runs.execute!({ limit: 5 }, { toolCallId: "t", messages: [] });
    expect(handler).toHaveBeenCalledWith({ limit: 5 });
    expect(result).toEqual({ code: "forbidden", message: "You cannot view this resource" });
  });

  it("drops the monitor summary for a role that cannot view monitors", () => {
    mockCheck.mockReturnValue(false);
    expect(createSreCopilotProjectTools(context)).not.toHaveProperty("listMonitorStatus");
  });

  it("cuts an oversized result and says so", async () => {
    const handler = jest.fn().mockResolvedValue({ structuredContent: { events: "x".repeat(20_000) } });
    mockRegistered.push({ name: "get_incident_timeline", readOnly: true, handler });
    const result = (await createSreCopilotProjectTools(context).get_incident_timeline.execute!({}, { toolCallId: "t", messages: [] })) as Record<string, unknown>;
    expect(result.truncated).toBe(true);
    expect((result.partialJson as string).length).toBe(16_000);
  });

  it("cuts an oversized list at whole items and says how many are shown", async () => {
    const events = Array.from({ length: 100 }, (_, i) => ({ id: i, text: "y".repeat(400) }));
    mockRegistered.push({ name: "get_incident_timeline", readOnly: true, handler: jest.fn().mockResolvedValue({ structuredContent: { events } }) });
    const result = (await createSreCopilotProjectTools(context).get_incident_timeline.execute!({}, { toolCallId: "t", messages: [] })) as { events: unknown[]; truncated: boolean; note: string };
    expect(result.truncated).toBe(true);
    expect(result.events.length).toBeGreaterThan(10);
    expect(result.events.length).toBeLessThan(100);
    expect(result.events.at(-1)).toEqual(events[99]);
    expect(result.note).toContain(`newest ${result.events.length} of 100 events`);
  });

  it("gives the model the current time to the minute, in UTC", () => {
    expect(copilotTimeRule(new Date("2026-12-04T05:06:59.123Z"))).toBe("The current time is 2026-12-04T05:06:00Z (UTC).");
  });

  it("moves nextCursor to the last run kept, so the next page does not skip the dropped rows", async () => {
    const runs = Array.from({ length: 50 }, (_, i) => ({ id: `run-${i}`, error: "x".repeat(600) }));
    mockRegistered.push({ name: "list_runs", readOnly: true, handler: jest.fn().mockResolvedValue({ structuredContent: { runs, nextCursor: "run-49" } }) });
    const result = (await createSreCopilotProjectTools(context).list_runs.execute!({}, { toolCallId: "t", messages: [] })) as { runs: Array<{ id: string }>; nextCursor: string };
    expect(result.runs.length).toBeLessThan(50);
    expect(result.nextCursor).toBe(result.runs.at(-1)!.id);
  });

  it("drops a cursor it cannot move, instead of one that skips the rows it cut", async () => {
    const runs = Array.from({ length: 50 }, (_, i) => ({ runId: `run-${i}`, error: "x".repeat(600) }));
    mockRegistered.push({ name: "list_runs", readOnly: true, handler: jest.fn().mockResolvedValue({ structuredContent: { runs, nextCursor: "run-49" } }) });
    const result = (await createSreCopilotProjectTools(context).list_runs.execute!({}, { toolCallId: "t", messages: [] })) as { runs: unknown[]; nextCursor?: string; note: string };
    expect(result.runs.length).toBeLessThan(50);
    expect(result).not.toHaveProperty("nextCursor");
    expect(result.note).toMatch(/Add a filter/);
  });

  it("prints a time the list filters accept", () => {
    const iso = copilotTimeRule(new Date()).match(/\d{4}-\S+Z/)![0];
    expect(z.string().datetime({ offset: true }).safeParse(iso).success).toBe(true);
  });
});
