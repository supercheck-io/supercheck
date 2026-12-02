/** @jest-environment node */
jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/utils/db", () => {
  const agents = [
    { id: "stale", name: "edge-stale", status: "connected", version: null, region: null, networkLabel: null, lastHeartbeatAt: new Date(Date.now() - 10 * 60_000) },
    { id: "fresh", name: "edge-fresh", status: "connected", version: null, region: null, networkLabel: null, lastHeartbeatAt: new Date() },
  ];
  let calls = 0;
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.where = () => chain;
  chain.orderBy = () => Promise.resolve(calls++ === 0 ? [] : agents);
  return { db: { select: () => chain } };
});

import { getSreConnectorSetupOptions } from "./sre-connectors";

it("reports a stale connected agent as disconnected in the connector picker options", async () => {
  const result = await getSreConnectorSetupOptions();
  expect(result.success).toBe(true);
  expect(result.options.privateAgents.map((agent) => [agent.id, agent.status])).toEqual([
    ["stale", "disconnected"],
    ["fresh", "connected"],
  ]);
});
