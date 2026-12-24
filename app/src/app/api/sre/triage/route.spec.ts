/** @jest-environment node */
// Permission denials ask whether the organization is pending deletion; these specs run without a database.
jest.mock("@/lib/deletion/org-state", () => {
  const overrides: Record<string, unknown> = {
    isOrgPendingDeletion: async () => false,
    isProjectDeleted: async () => false,
    isProjectOrgPending: async () => false,
    permissionDeniedResponse: async (_org: unknown, message: string) => Response.json({ error: message }, { status: 403 }),
    permissionDeniedResult: async (_org: unknown, message: string) => ({ success: false, error: message, message }),
  };
  return new Proxy({}, { get: (_t, key: string) => (key in overrides ? overrides[key] : jest.requireActual("@/lib/deletion/org-state")[key]) });
});

import { NextRequest } from "next/server";

import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {
    constructor(message: string, readonly reason: string) { super(message); }
  },
  subscriptionService: {
    blockUntilSubscribed: jest.fn(async () => {}),
    requireValidPolarCustomer: jest.fn(async () => {}),
  },
}));


// The organization run cap needs a real transaction; it is covered in auto-investigate.db.spec.ts.
jest.mock("@/sre/lib/run-insert", () => ({
  ...jest.requireActual("@/sre/lib/run-insert"),
  insertSreRun: (database: { insert: (table: unknown) => { values: (row: unknown) => { returning: () => unknown } } }, values: unknown) =>
    database.insert(jest.requireActual("@/db/schema").sreInvestigationRuns).values(values).returning(),
}));
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    transaction: jest.fn(),
  },
}));

jest.mock("@/sre/lib/stale-run-recovery", () => ({ failStaleSreInvestigationRunsForIncident: jest.fn() }));
// The triage runner notifies in the background; the real notifier opens a Redis client that keeps Jest alive.
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn().mockResolvedValue(undefined) }));

jest.mock("@/lib/auth-context", () => ({
  authErrorResponse: (error: Error) => Response.json({ error: error.message }, { status: 401 }),
  authErrorStatus: (e: unknown) => ((e as { status?: number })?.status === 403 ? 403 : 401),
  requireAuthContext: jest.fn(),
  isAuthError: jest.fn((error: unknown) => error instanceof Error && error.message === "Authentication required"),
}));

jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
}));

jest.mock("@/lib/sre/sre-daily-token-limit", () => ({
  sreDailyTokenLimitResponse: jest.fn().mockResolvedValue(null),
  recordSreTokenUsage: jest.fn(),
  assertSreDailyTokenLimit: jest.fn(),
  checkSreDailyTokenLimit: jest.fn().mockResolvedValue({ allowed: true, resetTime: 0 }),
}));

jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  checkSreTriageRateLimit: jest.fn(),
}));

jest.mock("@/lib/ai/ai-provider", () => ({
  getActualModelName: jest.fn(() => "test-model"),
}));

jest.mock("@/sre/lib/agent-runner", () => ({
  runSreAgent: jest.fn(),
}));

jest.mock("@/sre/tools/evidence-tools", () => ({
  createSreEvidenceTools: jest.fn(() => ({ listNativeEvidence: {}, listConnectorEvidence: {} })),
}));

jest.mock("@/sre/agents/triage", () => ({
  buildSreTriageSystemPrompt: jest.fn(() => "triage system"),
  buildSreTriagePrompt: jest.fn(() => "triage prompt"),
}));

import { POST } from "./route";

const { db: mockDb } = jest.requireMock("@/utils/db") as {
  db: {
    select: jest.Mock;
    insert: jest.Mock;
    update: jest.Mock;
    transaction: jest.Mock;
  };
};
const { requireAuthContext: mockRequireProjectContext } = jest.requireMock("@/lib/auth-context") as {
  requireAuthContext: jest.Mock;
};
const { checkPermissionWithContext: mockCheckPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as {
  checkPermissionWithContext: jest.Mock;
};
const { checkSreTriageRateLimit: mockCheckSreTriageRateLimit } = jest.requireMock("@/lib/sre/sre-rate-limiter") as {
  checkSreTriageRateLimit: jest.Mock;
};
const { runSreAgent: mockRunSreAgent } = jest.requireMock("@/sre/lib/agent-runner") as {
  runSreAgent: jest.Mock;
};
const { createSreEvidenceTools: mockCreateSreEvidenceTools } = jest.requireMock("@/sre/tools/evidence-tools") as {
  createSreEvidenceTools: jest.Mock;
};

const originalTriageFlag = process.env.SRE_ENABLED;

const context = {
  userId: "018f0000-0000-7000-8000-000000000001",
  organizationId: "018f0000-0000-7000-8000-000000000002",
  project: { id: "018f0000-0000-7000-8000-000000000003", name: "Prod", organizationId: "018f0000-0000-7000-8000-000000000002" },
};

function request(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/sre/triage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function mockIncidentSelect(rows: Array<Record<string, unknown>>) {
  const limit = jest.fn().mockResolvedValue(rows);
  const groupBy = jest.fn(() => ({ limit }));
  const where = jest.fn(() => ({ groupBy }));
  const leftJoinEvidence = jest.fn(() => ({ where }));
  const leftJoinServices = jest.fn(() => ({ leftJoin: leftJoinEvidence }));
  const from = jest.fn(() => ({ leftJoin: leftJoinServices }));
  mockDb.select.mockReturnValueOnce({ from });
}

function mockRunInsert(run: Record<string, unknown>) {
  const returning = jest.fn().mockResolvedValue([run]);
  const values = jest.fn(() => ({ returning }));
  mockDb.insert.mockReturnValueOnce({ values });
}

function mockFailedRunUpdate() {
  const where = jest.fn().mockResolvedValue([]);
  const set = jest.fn(() => ({ where }));
  mockDb.update.mockReturnValueOnce({ set });
  return set;
}

function mockSuccessTransaction() {
  const updates: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      update: jest.fn(() => ({
        set: jest.fn((values: Record<string, unknown>) => {
          updates.push(values);
          return { where: jest.fn(() => Object.assign(Promise.resolve([]), { returning: async () => [{ id: "run" }] })) };
        }),
      })),
      insert: jest.fn(() => ({
        values: jest.fn((values: Record<string, unknown>) => {
          inserts.push(values);
          return Promise.resolve([]);
        }),
      })),
    };
    return callback(tx);
  });
  return { updates, inserts };
}

describe("SRE triage API", () => {
  beforeEach(() => {
    jest.mocked(subscriptionService.blockUntilSubscribed).mockReset().mockResolvedValue();
    jest.mocked(subscriptionService.requireValidPolarCustomer).mockReset().mockResolvedValue();
    jest.clearAllMocks();
    process.env.SRE_ENABLED = "true";
    mockRequireProjectContext.mockResolvedValue(context);
    mockCheckPermissionWithContext.mockReturnValue(true);
    mockCheckSreTriageRateLimit.mockResolvedValue({ allowed: true });
    mockRunSreAgent.mockResolvedValue({ text: "Likely dependency latency", modelId: "test-model", finishReason: "stop", usage: {} });
  });

  afterAll(() => {
    if (originalTriageFlag === undefined) {
      delete process.env.SRE_ENABLED;
    } else {
      process.env.SRE_ENABLED = originalTriageFlag;
    }
  });

  it.each(["blockUntilSubscribed", "requireValidPolarCustomer"] as const)(
    "rejects direct model requests when %s denies access", async (guard) => {
      jest.mocked(subscriptionService[guard]).mockRejectedValue(
        new SubscriptionAccessDeniedError("Subscription required", "subscription_required"),
      );
      const response = await POST(new NextRequest("http://localhost/api/sre/triage", {
        method: "POST", body: JSON.stringify({ incidentId: "018f0000-0000-7000-8000-000000000001" }),
      }));
      expect(response.status).toBe(402);
      expect(jest.requireMock("@/utils/db").db.select).not.toHaveBeenCalled();
      expect(await response.json()).toEqual(expect.objectContaining({ code: "subscription_required" }));
    },
  );

  it("returns 503 without database work when disabled for an authenticated caller", async () => {
    process.env.SRE_ENABLED = "false";

    const response = await POST(request({ incidentId: "018f0000-0000-7000-8000-000000000004" }));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({
      error: "SRE triage is not enabled",
      code: "feature_disabled",
      enabledBy: "SRE_ENABLED",
    });
    expect(mockRequireProjectContext).toHaveBeenCalled();
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callers before disclosing the feature flag", async () => {
    process.env.SRE_ENABLED = "false";
    mockRequireProjectContext.mockRejectedValueOnce(new Error("Authentication required"));

    const response = await POST(request({ incidentId: "018f0000-0000-7000-8000-000000000004" }));

    expect(response.status).toBe(401);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("rejects users without incident or investigation permissions before database writes", async () => {
    mockCheckPermissionWithContext
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);

    const response = await POST(request({ incidentId: "018f0000-0000-7000-8000-000000000004" }));

    expect(response.status).toBe(403);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON as a bad request", async () => {
    const response = await POST(new NextRequest("http://localhost/api/sre/triage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad-json",
    }));

    expect(response.status).toBe(400);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("rate limits expensive triage runs before database work", async () => {
    mockCheckSreTriageRateLimit.mockResolvedValue({
      allowed: false,
      remaining: 0,
      resetTime: Date.now() + 300_000,
    });

    const response = await POST(request({
      incidentId: "018f0000-0000-7000-8000-000000000004",
    }));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("runs read-only stored-evidence triage and records the result", async () => {
    const incidentId = "018f0000-0000-7000-8000-000000000004";
    const runId = "018f0000-0000-7000-8000-000000000005";
    mockIncidentSelect([{
      id: incidentId,
      title: "Checkout latency",
      severity: "sev2",
      status: "triggered",
      primaryServiceId: "018f0000-0000-7000-8000-000000000006",
      primaryServiceName: "checkout",
      evidenceCount: 2,
      connectorEvidenceCount: 1,
    }]);
    mockRunInsert({ id: runId });
    const transaction = mockSuccessTransaction();

    const response = await POST(request({ incidentId }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      success: true,
      investigationRunId: runId,
      summary: "Likely dependency latency",
      modelId: "test-model",
      finishReason: "stop",
    });
    expect(mockCreateSreEvidenceTools).toHaveBeenCalledWith({
      organizationId: context.organizationId,
      projectId: context.project.id,
      incidentId,
    });
    expect(mockRunSreAgent).toHaveBeenCalledWith(expect.objectContaining({
      system: "triage system",
      prompt: "triage prompt",
      tools: { listNativeEvidence: {}, listConnectorEvidence: {} },
    }));
    expect(transaction.updates[0]).toEqual(expect.objectContaining({ status: "completed", rootCauseHypothesis: "Likely dependency latency" }));
    expect(transaction.updates[1]).toEqual(expect.objectContaining({ triageInvestigationRunId: runId }));
    expect(transaction.inserts[0]).toEqual(expect.objectContaining({
      incidentId,
      eventType: "ai_finding",
      actorType: "agent",
      agentRunId: runId,
    }));
  });

  it("marks the investigation run failed when the agent fails", async () => {
    const incidentId = "018f0000-0000-7000-8000-000000000004";
    const runId = "018f0000-0000-7000-8000-000000000005";
    mockIncidentSelect([{
      id: incidentId,
      title: "Checkout latency",
      severity: "sev2",
      status: "triggered",
      primaryServiceId: null,
      primaryServiceName: null,
      evidenceCount: 0,
      connectorEvidenceCount: 0,
    }]);
    mockRunInsert({ id: runId });
    mockRunSreAgent.mockRejectedValueOnce(new Error('provider unavailable: {"api_key":"fixture-secret"}'));
    const setFailedValues = mockFailedRunUpdate();

    const response = await POST(request({ incidentId }));
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({ error: "SRE triage failed", investigationRunId: runId });
    expect(setFailedValues).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      agentStateSnapshot: { mode: "sre_triage_api", error: "SRE triage failed" },
    }));
  });
});
