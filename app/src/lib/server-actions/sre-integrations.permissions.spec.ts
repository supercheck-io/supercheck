/** @jest-environment node */
const mockDb = jest.fn();

jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/deletion/org-state", () => ({
  permissionDeniedResult: async (_org: unknown, message: string) => ({ success: false, error: message, message }),
}));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", orgPendingDeletion: false, project: { id: "p1", userRole: "project_editor" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => false }));
jest.mock("@/utils/db", () => ({ db: Object.fromEntries(["select", "insert", "update", "transaction"].map((name) => [name, (...args: unknown[]) => mockDb(...args)])) }));

import * as queries from "./sre-diagnostic-queries";
import * as links from "./sre-integration-bindings";

const id = "018f0000-0000-7000-8000-0000000000c1";
const query = {
  connectorId: id, name: "Errors", queryType: "promql" as const, template: 'up{service="$service"}', parameterSchema: { service: "string" },
  allowlist: { service: ["checkout"] }, maxRows: 10, maxBytes: 256_000, maxSeconds: 10,
};

it.each([
  ["list saved queries", () => queries.getSreDiagnosticQueries(), "manage saved queries"],
  ["saved query options", () => queries.getSreDiagnosticQuerySetupOptions(), "manage saved queries"],
  ["create a saved query", () => queries.createSreDiagnosticQuery(query), "manage saved queries"],
  ["disable a saved query", () => queries.disableSreDiagnosticQuery({ id }), "manage saved queries"],
  ["list alert links", () => links.getSreIntegrationBindings(), "view alert links"],
  ["alert link options", () => links.getSreIntegrationBindingSetupOptions(), "view alert links"],
  ["create an alert link", () => links.createSreIntegrationBinding({ notificationProviderId: id, externalConnectorId: id, serviceIds: [], metadata: {} }), "manage alert links"],
  ["disable an alert link", () => links.disableSreIntegrationBinding({ id }), "manage alert links"],
])("%s: says the role is not allowed instead of a general failure", async (_name, run, action) => {
  expect(await run()).toMatchObject({ success: false, error: `Insufficient permissions to ${action}` });
  expect(mockDb).not.toHaveBeenCalled();
});
