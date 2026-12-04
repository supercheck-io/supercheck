import { type ConnectorDefinition, type ConnectorSearchParams } from "@/lib/sre/connectors";
import { type PrivateAgentRecord } from "./agent-registry";
import { routeSreConnectorQuery } from "./job-router";

const connector: ConnectorDefinition & { privateAgentId?: string | null; endpointUrl?: string | null } = {
  id: "connector_1",
  type: "prometheus",
  riskLevel: "low",
  permissionLevel: "read",
  sideEffectLevel: "none",
  surfaces: ["metrics"],
  evidenceTypes: ["metric"],
  requires: ["credentials", "network"],
  status: "valid",
  scopedServiceIds: ["service_1"],
  defaultTimeWindowMinutes: 60,
  outputLimits: { maxRows: 100, maxBytes: 10_000, maxSeconds: 10 },
  privateAgentId: "agent_1",
  endpointUrl: "https://prometheus.internal",
};

const params: ConnectorSearchParams = {
  query: "up",
  serviceId: "service_1",
  timeWindow: {
    start: new Date("2026-06-21T10:00:00.000Z"),
    end: new Date("2026-06-21T10:10:00.000Z"),
  },
  budget: { maxRows: 10, maxBytes: 1_000, maxSeconds: 5, maxCost: 0 },
};

const agent: PrivateAgentRecord = {
  id: "agent_1",
  organizationId: "org_1",
  projectId: "project_1",
  name: "prod-vpc-agent",
  status: "connected",
  agentMode: "connector_proxy",
  version: "1.0.0",
  region: "us-east",
  networkLabel: "prod-vpc",
  lastHeartbeatAt: new Date("2026-06-21T10:09:30.000Z"),
  lastError: null,
  supportsSreConnectors: true,
  supportsHttpMonitoring: false,
  supportsPlaywright: false,
  supportsK6: false,
  supportsNetworkChecks: false,
};

describe("routeSreConnectorQuery", () => {
  it("routes private-network connector queries to healthy private agents", () => {
    const decision = routeSreConnectorQuery({
      organizationId: "org_1",
      projectId: "project_1",
      connector,
      params,
      agents: [agent],
      now: new Date("2026-06-21T10:10:00.000Z"),
    });

    expect(decision).toMatchObject({
      routed: true,
      jobClass: "sre_connector_query",
      privateAgentId: "agent_1",
    });

    if (decision.routed) {
      expect(decision.idempotencyKey).toHaveLength(64);
      expect(decision.jobSpecHash).toHaveLength(64);
      expect(decision.jobSpec).toMatchObject({
        jobClass: "sre_connector_query",
        connectorId: "connector_1",
        connectorType: "prometheus",
        endpointUrl: "https://prometheus.internal",
        serviceId: "service_1",
        query: "up",
      });
      expect(JSON.stringify(decision.jobSpec)).not.toContain("secret");
    }
  });

  it("passes a generated count's instant flag to the agent only when set, with its own idempotency key", () => {
    const route = (extra: object) =>
      routeSreConnectorQuery({
        organizationId: "org_1",
        projectId: "project_1",
        connector,
        params: { ...params, ...extra },
        agents: [agent],
        now: new Date("2026-06-21T10:10:00.000Z"),
      });
    const plain = route({});
    const instant = route({ instant: true });
    if (!plain.routed || !instant.routed) throw new Error("expected routed");
    expect(instant.jobSpec.instant).toBe(true);
    expect(instant.jobSpec.timeWindow.end).toBe(plain.jobSpec.timeWindow.end);
    // An older agent ignores the flag and runs query_range over this window: it must hold a single step.
    expect(Date.parse(instant.jobSpec.timeWindow.end) - Date.parse(instant.jobSpec.timeWindow.start)).toBe(1);
    expect(Date.parse(plain.jobSpec.timeWindow.end) - Date.parse(plain.jobSpec.timeWindow.start)).toBeGreaterThan(1);
    expect(plain.jobSpec).not.toHaveProperty("instant");
    expect(instant.idempotencyKey).not.toBe(plain.idempotencyKey);
  });

  it("gives identical searches a few milliseconds apart one idempotency key but keeps each exact window", () => {
    const at = (end: number, minutes = 10, now = new Date(end)) =>
      routeSreConnectorQuery({
        organizationId: "org_1",
        projectId: "project_1",
        connector,
        params: { ...params, timeWindow: { start: new Date(end - minutes * 60_000), end: new Date(end) } },
        agents: [agent],
        now,
      });
    const end = Date.parse("2026-06-21T10:10:00.000Z") + 1_000;
    const first = at(end);
    const second = at(end + 7);
    if (!first.routed || !second.routed) throw new Error("expected routed");
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.jobSpec.timeWindow.end).not.toBe(first.jobSpec.timeWindow.end);
    expect(second.jobSpecHash).not.toBe(first.jobSpecHash);
    const longer = at(end, 30);
    const later = at(end + 60_000, 10, new Date(end));
    if (!longer.routed || !later.routed) throw new Error("expected routed");
    expect(longer.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(later.idempotencyKey).not.toBe(first.idempotencyKey);
    // A fixed (anchored) end repeated later must not rejoin the old job.
    const repeat = at(end, 10, new Date(end + 31_000));
    if (!repeat.routed) throw new Error("expected routed");
    expect(repeat.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("uses direct execution when no private agent is configured", () => {
    const decision = routeSreConnectorQuery({
      organizationId: "org_1",
      projectId: "project_1",
      connector: { ...connector, privateAgentId: null },
      params,
      agents: [agent],
    });

    expect(decision).toEqual({
      routed: false,
      code: "direct_connector",
      reason: "Connector is configured for direct execution",
    });
  });

  it("routes expansion connector types implemented by the private agent runner", () => {
    const decision = routeSreConnectorQuery({
      organizationId: "org_1",
      projectId: "project_1",
      connector: { ...connector, type: "tempo", surfaces: ["traces"], evidenceTypes: ["trace"] },
      params,
      agents: [agent],
      now: new Date("2026-06-21T10:10:00.000Z"),
    });

    expect(decision).toMatchObject({
      routed: true,
      jobClass: "sre_connector_query",
      privateAgentId: "agent_1",
    });
    if (decision.routed) {
      expect(decision.jobSpec.connectorType).toBe("tempo");
    }
  });

  it("rejects stale private agents", () => {
    const decision = routeSreConnectorQuery({
      organizationId: "org_1",
      projectId: "project_1",
      connector,
      params,
      agents: [agent],
      now: new Date("2026-06-21T10:20:00.000Z"),
    });

    expect(decision).toMatchObject({ routed: false, code: "private_agent_unhealthy" });
  });

  it("tells the user to upgrade an older agent instead of routing a type it cannot run", () => {
    const decision = routeSreConnectorQuery({
      organizationId: "org_1",
      projectId: "project_1",
      connector: { ...connector, type: "jira" },
      params,
      agents: [agent],
      now: new Date("2026-06-21T10:10:00.000Z"),
    });
    expect(decision).toMatchObject({ routed: false, code: "private_agent_outdated" });
    if (!decision.routed) expect(decision.reason).toContain("Upgrade");
  });

  it("routes any type the agent reported in its heartbeat", () => {
    const decision = routeSreConnectorQuery({
      organizationId: "org_1",
      projectId: "project_1",
      connector: { ...connector, type: "jira" },
      params,
      agents: [{ ...agent, metadata: { sreConnectorTypes: ["jira", "prometheus"] } }],
      now: new Date("2026-06-21T10:10:00.000Z"),
    });
    expect(decision).toMatchObject({ routed: true });
  });
});
