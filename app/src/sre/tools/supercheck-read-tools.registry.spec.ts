/** @jest-environment node */

// The real MCP registry, so a new MCP tool cannot reach Copilot unless it is read-only.
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));

import { asSchema } from "ai";
import { createSreCopilotProjectTools } from "./supercheck-read-tools";

it("gives Copilot the MCP read tools and none of the write tools", () => {
  const names = Object.keys(
    createSreCopilotProjectTools({ userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "project_viewer" } }),
  );
  expect(names).toEqual(expect.arrayContaining(["list_tests", "list_jobs", "list_runs", "get_run", "list_monitors", "get_monitor", "list_incidents", "get_incident", "list_status_pages", "list_services", "listMonitorStatus"]));
  for (const write of ["create_incident", "resolve_incident", "acknowledge_incident", "assign_incident", "create_maintenance_window", "delete_maintenance_window", "investigate_incident", "triage_incident", "prepare_local_authoring"]) {
    expect(names).not.toContain(write);
  }
});

it("gives the model each MCP tool's own arguments, and refuses a misspelled one instead of ignoring it", async () => {
  const tools = createSreCopilotProjectTools({ userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "project_viewer" } });
  for (const [name, tool] of Object.entries(tools)) {
    expect([name, (await asSchema(tool.inputSchema).jsonSchema).type]).toEqual([name, "object"]);
  }
  const runs = asSchema(tools.list_runs.inputSchema);
  expect((await runs.jsonSchema).properties).toHaveProperty("status");
  expect(await runs.validate!({ limit: 5 })).toMatchObject({ success: true });
  expect(await runs.validate!({ statuss: "failed" })).toMatchObject({ success: false });
});
