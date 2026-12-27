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

const dbSelect = jest.fn();
const dbDeleteWhere = jest.fn();
const mockInMaintenance = jest.fn(async (): Promise<Set<string>> => new Set());
jest.mock("@/lib/maintenance/predicate", () => ({ monitorsInMaintenance: () => mockInMaintenance() }));
jest.mock("@/utils/db", () => ({
  db: { select: (...a: unknown[]) => dbSelect(...a), delete: () => ({ where: (...a: unknown[]) => dbDeleteWhere(...a) }), transaction: jest.fn() },
}));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ userId: "u", organizationId: "org-1", project: { id: "project-1", name: "P" }, isCliAuth: false })),
  isAuthError: jest.fn(() => false),
  authErrorStatus: jest.fn(() => 401),
  authErrorResponse: jest.fn((error: Error) => jest.requireActual("next/server").NextResponse.json({ error: error.message }, { status: 401 })),
}));
jest.mock("@/lib/session-security", () => ({ checkMonitorApiRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() },
  SubscriptionAccessDeniedError: class extends Error {},
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true), isImpersonatedSession: jest.fn(async () => false) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const monitorResumeBlockedResponse = jest.fn();
jest.mock("@/lib/execution/trial-interval-response", () => ({
  trialIntervalErrorResponse: jest.fn().mockResolvedValue(null),
  monitorResumeBlockedResponse: (...a: unknown[]) => monitorResumeBlockedResponse(...a),
  freeMonitorErrorResponse: jest.fn().mockResolvedValue(null),
}));
const insertWithinPlanLimit = jest.fn();
jest.mock("@/lib/middleware/plan-limit-lock", () => ({ insertWithinPlanLimit: (...a: unknown[]) => insertWithinPlanLimit(...a) }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkMonitorLimit: jest.fn(), ResumeRefusedError: class extends Error {}, resumeRefusalResponse: jest.fn() }));
const assertAgentMonitorRunnable = jest.fn();
jest.mock("@/lib/monitor-write", () => ({ ...jest.requireActual("@/lib/monitor-write"), assertAgentMonitorRunnable: (...a: unknown[]) => assertAgentMonitorRunnable(...a) }));
jest.mock("@/lib/monitor-service", () => ({ insertMonitorRecord: jest.fn(), scheduleCreatedMonitor: jest.fn(), updateMonitorHandler: jest.fn(), MonitorTargetChangedError: class MonitorTargetChangedError extends Error {} }));
jest.mock("@/lib/location-registry", () => ({
  getProjectAvailableLocationCodes: jest.fn().mockResolvedValue([]),
  getWorkloadCapableLocationCodes: jest.fn().mockResolvedValue([]),
  getAllEnabledLocationCodes: jest.fn(),
  getDefaultLocationCodes: jest.fn(),
  getFirstDefaultLocationCode: jest.fn(),
  hasProjectLocationRestrictions: jest.fn(),
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR: "restricted",
}));
jest.mock("@/lib/worker-registry", () => ({ getActiveWorkerQueueNames: jest.fn() }));
const deleteScheduledMonitor = jest.fn(async (_id?: string) => true);
jest.mock("@/lib/monitor-scheduler", () => ({ deleteScheduledMonitor: (id: string) => deleteScheduledMonitor(id) }));
jest.mock("@/lib/creators", () => ({ loadCreators: jest.fn() }));

jest.mock("@/lib/sre/connectors/endpoint-policy", () => ({
  lookupBounded: jest.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));
import { GET, POST, PUT } from "./route";
import { MonitorScheduleError } from "@/lib/monitor-write";

const post = (alertConfig: object) =>
  POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "http_request", target: "https://example.com", alertConfig }),
      headers: { "content-type": "application/json" },
    }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  dbSelect.mockReturnValue({ from: () => ({ where: async () => [] }) });
});

describe("create without alertConfig", () => {
  const { insertMonitorRecord, scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { insertMonitorRecord: jest.Mock; scheduleCreatedMonitor: jest.Mock };
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
  const createWith = (extra: object) =>
    POST(
      new NextRequest("http://localhost/api/monitors", {
        method: "POST",
        body: JSON.stringify({ name: "m", type: "http_request", target: "https://example.com", ...extra }),
        headers: { "content-type": "application/json" },
      }),
    );

  beforeEach(() => {
    checkPermissionWithContext.mockReturnValue(true);
    dbSelect.mockReturnValue({ from: () => ({ where: async () => [], innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "new" }] }) }) }) });
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (tx: unknown) => Promise<unknown> }) => {
      const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) };
      await opts.insert(tx);
      return { ok: true, row: { newMonitor: { id: "new" }, enabled: true } };
    });
    insertMonitorRecord.mockResolvedValue({ newMonitor: { id: "new" }, enabled: true });
    scheduleCreatedMonitor.mockResolvedValue({ id: "new" });
  });

  it("gets the incident defaults (API, CLI and config-as-code creates)", async () => {
    expect((await createWith({})).status).toBe(201);
    expect(insertMonitorRecord.mock.calls[0][0].alertConfig).toMatchObject({ incidentEnabled: true, incidentSeverity: "sev2", autoResolveIncident: true });
  });

  it.each([
    ["heartbeat", { target: undefined, config: {} }, { failureThreshold: 1, warnings: { heartbeat_late: false } }],
  ])("applies the %s defaults when alertConfig is omitted", async (type, extra, expected) => {
    const res = await createWith({ type, ...extra });
    expect(res.status).toBe(201);
    expect(insertMonitorRecord.mock.calls[0][0].alertConfig).toMatchObject({ incidentEnabled: true, incidentSeverity: "sev2", ...expected });
  });

  it("keeps the incident defaults when only a runbook link is sent", async () => {
    expect((await createWith({ alertConfig: { runbookUrl: "https://wiki.example.com/a" } })).status).toBe(201);
    expect(insertMonitorRecord.mock.calls[0][0].alertConfig).toMatchObject({ incidentEnabled: true, incidentSeverity: "sev2", autoResolveIncident: true, runbookUrl: "https://wiki.example.com/a" });
  });

  it("treats alertConfig null like omitted", async () => {
    expect((await createWith({ alertConfig: null })).status).toBe(201);
    expect(insertMonitorRecord.mock.calls[0][0].alertConfig).toMatchObject({ incidentEnabled: true });
  });

  it("keeps an explicit alertConfig of enabled:false without adding incident defaults", async () => {
    expect((await createWith({ alertConfig: { enabled: false } })).status).toBe(201);
    const stored = insertMonitorRecord.mock.calls[0][0].alertConfig;
    expect(stored).toMatchObject({ enabled: false });
    expect(stored.incidentEnabled).toBeUndefined();
  });
});

it("returns 403 to a caller without monitor:create before rate limiting or billing checks", async () => {
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
  const { checkMonitorApiRateLimit } = jest.requireMock("@/lib/session-security") as { checkMonitorApiRateLimit: jest.Mock };
  const { subscriptionService } = jest.requireMock("@/lib/services/subscription-service") as {
    subscriptionService: { blockUntilSubscribed: jest.Mock; requireValidPolarCustomer: jest.Mock };
  };
  checkPermissionWithContext.mockReturnValueOnce(false);
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(res.status).toBe(403);
  expect(checkPermissionWithContext).toHaveBeenCalledWith("monitor", "create", expect.objectContaining({ organizationId: "org-1" }));
  expect(checkMonitorApiRateLimit).not.toHaveBeenCalled();
  expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
  expect(subscriptionService.requireValidPolarCustomer).not.toHaveBeenCalled();
});

it("rejects a private monitor target with 400 before inserting", async () => {
  const res = await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "http_request", target: "http://169.254.169.254/latest" }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("Invalid monitor target");
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("refuses a timeout above the 300 s per-check ceiling on create, even with a long interval", async () => {
  const res = await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "http_request", target: "https://example.com", frequencyMinutes: 60, config: { timeoutSeconds: 301 } }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("at most 300");
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("names the http(s) rule for an ftp:// website target instead of reporting it missing", async () => {
  const res = await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "website", target: "ftp://example.com" }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: "Invalid monitor target", details: "target must be a valid HTTP or HTTPS URL" });
});

it.each([
  [{ method: "FOO" }],
  [{ expectedStatusCodes: "abc" }],
])("rejects invalid http config %j before inserting", async (config) => {
  const res = await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "http_request", target: "https://example.com", config }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("Invalid monitor configuration");
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

const PROVIDER = "00000000-0000-4000-8000-0000000000ab";
it("accepts a heartbeat whose only alert is an enabled warning, and rejects it for a type without warnings", async () => {
  const body = (type: string) => ({
    name: "m",
    type,
    ...(type === "heartbeat" ? { frequencyMinutes: 60 } : { target: "https://example.com" }),
    alertConfig: { enabled: true, notificationProviders: [PROVIDER], alertOnFailure: false, alertOnRecovery: false, warnings: { heartbeat_late: true } },
  });
  // The channel belongs to the project, so only the alert-type rule can reject.
  dbSelect.mockReturnValue({ from: () => ({ where: async () => [{ id: PROVIDER }] }) });
  const create = (type: string) =>
    POST(new NextRequest("http://localhost/api/monitors", { method: "POST", body: JSON.stringify(body(type)), headers: { "content-type": "application/json" } }));
  const http = await create("http_request");
  expect(http.status).toBe(400);
  expect((await http.json()).error).toBe("At least one alert type must be selected when alerts are enabled");
  const heartbeat = await create("heartbeat");
  expect(heartbeat.status).not.toBe(400);
  expect(insertWithinPlanLimit).toHaveBeenCalledTimes(1);
});

it("rejects an unknown incidentSeverity instead of dropping it", async () => {
  const res = await post({ enabled: false, notificationProviders: [], incidentSeverity: "sev9" });
  expect(res.status).toBe(400);
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("lets an enabled alert have no channel while incidents are on, and rejects it when they are off", async () => {
  insertWithinPlanLimit.mockClear();
  const off = await post({ enabled: true, notificationProviders: [], alertOnFailure: true, incidentEnabled: false });
  expect(off.status).toBe(400);
  expect((await off.json()).error).toMatch(/notification channel/);
  const on = await post({ enabled: true, notificationProviders: [], alertOnFailure: true });
  // It passed the channel rule and reached the insert (mocked), so incident-only creation is accepted.
  expect(on.status).not.toBe(400);
  expect(insertWithinPlanLimit).toHaveBeenCalledTimes(1);
});

it("rejects a name over 255 characters with 400 before inserting", async () => {
  const res = await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "n".repeat(256), type: "http_request", target: "https://example.com" }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(res.status).toBe(400);
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("rejects notification providers outside the project before inserting (c14)", async () => {
  const res = await post({ enabled: true, notificationProviders: ["00000000-0000-4000-8000-0000000000aa"], alertOnFailure: true });
  expect(res.status).toBe(400);
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it.each([2.5, 0, -3, 101])("rejects failureThreshold %p (c16)", async (failureThreshold) => {
  const res = await post({ enabled: false, notificationProviders: [], failureThreshold });
  expect(res.status).toBe(400);
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("bulk PUT refuses to resume a paused monitor without a plan", async () => {
  dbSelect.mockReturnValue({
    from: () => ({ where: () => ({ limit: async () => [{ projectId: "project-1", organizationId: "org-1", status: "paused", type: "website", target: "https://example.com", config: {} }] }) }),
  });
  monitorResumeBlockedResponse.mockResolvedValue(Response.json({ error: "Active subscription required." }, { status: 402 }));
  const res = await PUT(
    new NextRequest("http://localhost/api/monitors", {
      method: "PUT",
      body: JSON.stringify({ id: "00000000-0000-4000-8000-000000000002", enabled: true }),
    }),
  );
  expect(res.status).toBe(402);
  expect(monitorResumeBlockedResponse).toHaveBeenCalledWith("org-1", "paused", expect.objectContaining({ enabled: true }));
});

it("removes the new monitor when it cannot be scheduled, so a retry does not duplicate it", async () => {
  const { scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { scheduleCreatedMonitor: jest.Mock };
  insertWithinPlanLimit.mockResolvedValue({ ok: true, row: { newMonitor: { id: "new-monitor" }, enabled: true } });
  scheduleCreatedMonitor.mockRejectedValue(new Error("redis down"));
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(res.status).toBe(500);
  expect(dbDeleteWhere).toHaveBeenCalledTimes(1);
});

it("answers a retryable 503 and removes the new monitor when Redis is down", async () => {
  const { scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { scheduleCreatedMonitor: jest.Mock };
  const { ExecutionQueueError } = jest.requireActual("@/lib/execution-errors");
  insertWithinPlanLimit.mockResolvedValue({ ok: true, row: { newMonitor: { id: "new-monitor" }, enabled: true } });
  scheduleCreatedMonitor.mockRejectedValue(new ExecutionQueueError("queue_unavailable", "Execution queue is temporarily unavailable"));
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(res.status).toBe(503);
  expect(dbDeleteWhere).toHaveBeenCalledTimes(1);
});

it("rejects a synthetic monitor that runs more often than every 5 minutes", async () => {
  const res = await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "synthetic_test", frequencyMinutes: 1, config: { testId: "00000000-0000-4000-8000-0000000000bb" } }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(res.status).toBe(400);
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("gates an enabled create before the insert transaction opens, answering 503 AGENT_WORKERS_PENDING", async () => {
  const { ExecutionQueueError } = jest.requireActual("@/lib/execution-errors");
  assertAgentMonitorRunnable.mockRejectedValueOnce(new ExecutionQueueError("agent_workers_pending", "pending"));
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBeTruthy();
  expect((await res.json()).code).toBe("AGENT_WORKERS_PENDING");
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("does not gate a disabled create", async () => {
  insertWithinPlanLimit.mockResolvedValue({ ok: true, row: null });
  await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({ name: "m", type: "http_request", target: "https://example.com", enabled: false, alertConfig: { enabled: false, notificationProviders: [] } }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(assertAgentMonitorRunnable).not.toHaveBeenCalled();
});

it("does not insert into a project deleted before the insert took its lock", async () => {
  const { insertMonitorRecord } = jest.requireMock("@/lib/monitor-service") as { insertMonitorRecord: jest.Mock };
  const forShare = jest.fn(async () => []);
  const executor = { select: () => ({ from: () => ({ where: () => ({ for: forShare }) }) }) };
  insertWithinPlanLimit.mockImplementation(async (opts: { insert: (e: unknown) => Promise<unknown> }) => ({ ok: true, row: await opts.insert(executor) }));
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(forShare).toHaveBeenCalledWith("share");
  expect(insertMonitorRecord).not.toHaveBeenCalled();
  expect(res.status).toBe(404);
});

it("opens a transaction for the project lock when no plan limit applies (self-hosted)", async () => {
  const { db } = jest.requireMock("@/utils/db") as { db: { transaction: jest.Mock } };
  const { insertMonitorRecord } = jest.requireMock("@/lib/monitor-service") as { insertMonitorRecord: jest.Mock };
  const forShare = jest.fn(async () => []);
  db.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb({ select: () => ({ from: () => ({ where: () => ({ for: forShare }) }) }) }));
  insertWithinPlanLimit.mockImplementation(async (opts: { insert: (e: unknown) => Promise<unknown> }) => ({ ok: true, row: await opts.insert(db) }));
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(db.transaction).toHaveBeenCalled();
  expect(forShare).toHaveBeenCalledWith("share");
  expect(insertMonitorRecord).not.toHaveBeenCalled();
  expect(res.status).toBe(404);
});

it("drops the schedule when the project was deleted between the insert and scheduling", async () => {
  const { scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { scheduleCreatedMonitor: jest.Mock };
  insertWithinPlanLimit.mockResolvedValue({ ok: true, row: { newMonitor: { id: "new-monitor" }, enabled: true } });
  scheduleCreatedMonitor.mockResolvedValue({ id: "new-monitor" });
  dbSelect.mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [] }) }), where: async () => [] }) });
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(deleteScheduledMonitor).toHaveBeenCalledWith("new-monitor");
  expect(res.status).toBe(404);
});

it("removes the schedule and the row when the post-scheduling check fails", async () => {
  const { scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { scheduleCreatedMonitor: jest.Mock };
  insertWithinPlanLimit.mockResolvedValue({ ok: true, row: { newMonitor: { id: "new-monitor" }, enabled: true } });
  scheduleCreatedMonitor.mockResolvedValue({ id: "new-monitor" });
  dbDeleteWhere.mockResolvedValue(undefined);
  dbSelect.mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => { throw new Error("db down"); } }) }), where: async () => [] }) });
  const res = await post({ enabled: false, notificationProviders: [] });
  expect(res.status).toBe(500);
  expect(deleteScheduledMonitor).toHaveBeenCalledWith("new-monitor");
  expect(dbDeleteWhere).toHaveBeenCalledTimes(1);
});

it("drops worker-owned config keys a client sends on create, so a certificate cannot be forged", async () => {
  const { insertMonitorRecord } = jest.requireMock("@/lib/monitor-service") as { insertMonitorRecord: jest.Mock };
  const executor = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) };
  insertWithinPlanLimit.mockImplementation(async (opts: { insert: (e: unknown) => Promise<unknown> }) => ({ ok: true, row: await opts.insert(executor) }));
  await POST(
    new NextRequest("http://localhost/api/monitors", {
      method: "POST",
      body: JSON.stringify({
        name: "m", type: "website", target: "https://example.com",
        config: { enableSslCheck: true, sslLastCheckedAt: "2026-01-01T00:00:00.000Z", sslCertificate: { valid: true, daysRemaining: 999 } },
        alertConfig: { enabled: false, notificationProviders: [] },
      }),
      headers: { "content-type": "application/json" },
    }),
  );
  const config = insertMonitorRecord.mock.calls[0][0].config;
  expect(config).toMatchObject({ enableSslCheck: true });
  expect(config).not.toHaveProperty("sslCertificate");
  expect(config).not.toHaveProperty("sslLastCheckedAt");
});

describe("collection write paths", () => {
  const MONITOR = "00000000-0000-4000-8000-000000000002";
  const { updateMonitorHandler, insertMonitorRecord } = jest.requireMock("@/lib/monitor-service") as {
    updateMonitorHandler: jest.Mock;
    insertMonitorRecord: jest.Mock;
  };
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
  const UPDATED_AT = new Date("2026-12-01T00:00:00.123Z");
  const stored = { updatedAt: UPDATED_AT, projectId: "project-1", organizationId: "org-1", type: "http_request", frequencyMinutes: 5, status: "up", alertConfig: null, target: "https://example.com", config: {} };
  const put = (body: object) =>
    PUT(new NextRequest("http://localhost/api/monitors", { method: "PUT", body: JSON.stringify({ id: MONITOR, ...body }) }));
  const postBody = (body: object) =>
    POST(new NextRequest("http://localhost/api/monitors", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));

  beforeEach(() => {
    dbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [stored] }) }) });
    updateMonitorHandler.mockResolvedValue({ id: MONITOR });
    monitorResumeBlockedResponse.mockResolvedValue(null);
  });

  it.each([["a string", "hello"], ["an array", ["a"]], ["a number", 5]])("POST rejects config that is %s", async (_label, config) => {
    const res = await postBody({ name: "x", type: "http_request", target: "https://example.com", config });
    expect(res.status).toBe(400);
  });

  it("PUT saves an edit that sends a legacy target back unchanged, but not another target with credentials", async () => {
    const target = "https://user:pass@example.com/";
    dbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ ...stored, target }] }) }) });
    expect((await put({ name: "renamed", target })).status).toBe(200);
    updateMonitorHandler.mockClear();
    expect((await put({ target: "https://user:other@example.com/" })).status).toBe(400);
    expect(updateMonitorHandler).not.toHaveBeenCalled();
  });

  it("PUT without alertConfig leaves alert settings and delivery rows alone (B1)", async () => {
    const res = await put({ name: "renamed" });
    expect(res.status).toBe(200);
    expect(updateMonitorHandler).toHaveBeenCalledWith(MONITOR, expect.objectContaining({ alertConfig: undefined }), {});
  });

  it("PUT with alertConfig null clears the config and the delivery rows together (B1, B2)", async () => {
    const res = await put({ alertConfig: null });
    expect(res.status).toBe(200);
    expect(updateMonitorHandler).toHaveBeenCalledWith(
      MONITOR,
      expect.objectContaining({ alertConfig: null }),
      { providerSync: { ids: [], organizationId: "org-1", projectId: "project-1" } },
    );
  });

  it("PUT validates provider ids even when alerts are disabled, then syncs the rows in the write (B2)", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    dbSelect
      .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [stored] }) }) })
      .mockReturnValueOnce({ from: () => ({ where: async () => [] }) });
    const res = await put({ alertConfig: { enabled: false, notificationProviders: [id] } });
    expect(res.status).toBe(400);
    expect(updateMonitorHandler).not.toHaveBeenCalled();
  });

  it("PUT passes the validated provider list to the write for a disabled config (B2)", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    dbSelect
      .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [stored] }) }) })
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ id }] }) });
    const res = await put({ alertConfig: { enabled: false, notificationProviders: [id] } });
    expect(res.status).toBe(200);
    expect(updateMonitorHandler.mock.calls[0][2]).toEqual({ providerSync: { ids: [id], organizationId: "org-1", projectId: "project-1" }, expectedUpdatedAt: UPDATED_AT.toISOString() });
  });

  it("PUT leaves rows alone when alertConfig has no notificationProviders", async () => {
    const res = await put({ alertConfig: { failureThreshold: 3 } });
    expect(res.status).toBe(200);
    expect(updateMonitorHandler.mock.calls[0][2]).toEqual({ expectedUpdatedAt: UPDATED_AT.toISOString() });
  });

  it("PUT audits a saved change, then answers 503, when the schedule cannot be updated", async () => {
    updateMonitorHandler.mockRejectedValue(new MonitorScheduleError(new Error("redis down"), { id: MONITOR } as never));
    const { logAuditEvent } = jest.requireMock("@/lib/audit-logger") as { logAuditEvent: jest.Mock };
    const res = await put({ frequencyMinutes: 10 });
    expect(res.status).toBe(503);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "monitor_updated", resourceId: MONITOR }));
  });

  it("PUT checks permission before existence and with the update action (B8)", async () => {
    checkPermissionWithContext.mockReturnValueOnce(false);
    const res = await put({ name: "x" });
    expect(res.status).toBe(403);
    expect(dbSelect).not.toHaveBeenCalled();
    expect(checkPermissionWithContext).toHaveBeenCalledWith("monitor", "update", expect.anything());
  });

  it.each([1.5, 0, 1441, "5"])("PUT rejects frequencyMinutes %p (B5)", async (frequencyMinutes) => {
    expect((await put({ frequencyMinutes })).status).toBe(400);
    expect(updateMonitorHandler).not.toHaveBeenCalled();
  });

  it("PUT rejects raising the timeout above, or the interval below, the other; a legacy invalid row keeps saving with a full config (B7)", async () => {
    expect((await put({ config: { timeoutSeconds: 301 } })).status).toBe(400);
    expect((await put({ frequencyMinutes: 1, config: { timeoutSeconds: 90 } })).status).toBe(400);
    dbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ ...stored, config: { timeoutSeconds: 3000 } }] }) }) });
    expect((await put({ name: "legacy row still saves", config: { timeoutSeconds: 3000 } })).status).toBe(200);
    expect((await put({ config: { timeoutSeconds: 3500 } })).status).toBe(400);
  });

  it("PUT answers 503 when the schedule cannot be updated after the save", async () => {
    updateMonitorHandler.mockRejectedValue(new MonitorScheduleError(new Error("redis down")));
    const res = await put({ frequencyMinutes: 10 });
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: expect.stringContaining("Retry the request") });
  });

  it("PUT maps a thrown { statusCode } object to its status instead of a 500 (B5)", async () => {
    updateMonitorHandler.mockRejectedValue({ statusCode: 404, message: "Monitor not found" });
    expect((await put({ name: "x" })).status).toBe(404);
  });

  it("POST rejects a non-integer frequency with 400 (B5)", async () => {
    const res = await postBody({ name: "m", type: "http_request", target: "https://example.com", frequencyMinutes: 2.5 });
    expect(res.status).toBe(400);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("POST maps the service's thrown validation object to 400 (B5)", async () => {
    insertWithinPlanLimit.mockRejectedValue({ statusCode: 400, message: "Invalid monitor data", errors: { fieldErrors: {} } });
    const res = await postBody({ name: "m", type: "http_request", target: "https://example.com" });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: "Invalid monitor data" });
  });

  it("POST rejects a timeout longer than the interval (B7)", async () => {
    const res = await postBody({ name: "m", type: "http_request", target: "https://example.com", frequencyMinutes: 1, config: { timeoutSeconds: 61 } });
    expect(res.status).toBe(400);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("POST stores credentials exactly as typed (B3)", async () => {
    const auth = { type: "basic", username: "ab${x}", password: "p<b>w$" };
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (tx: unknown) => Promise<unknown> }) => {
      const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) };
      await opts.insert(tx);
      return { ok: true, row: { newMonitor: { id: "new" }, enabled: true } };
    });
    await postBody({ name: "m", type: "http_request", target: "https://example.com", config: { auth } });
    expect(insertMonitorRecord).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ auth }) }), expect.anything());
  });

  it("POST links providers inside the insert transaction, and a failing link returns 400 with no monitor", async () => {
    const PID = "00000000-0000-4000-8000-0000000000aa";
    const values = jest.fn().mockReturnValue({ onConflictDoNothing: jest.fn() });
    const makeTx = (providers: { id: string }[]) => ({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }], then: (r: (v: unknown) => void) => r(providers) }) }) }),
      delete: () => ({ where: jest.fn() }),
      insert: () => ({ values }),
    });
    insertMonitorRecord.mockResolvedValue({ newMonitor: { id: "new" }, enabled: true });
    // Outside-project check before the transaction passes (dbSelect), the in-transaction sync decides.
    dbSelect.mockReturnValue({ from: () => ({ where: async () => [{ id: PID }], innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "new" }] }) }) }) });
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (tx: unknown) => Promise<unknown> }) => ({
      ok: true,
      row: await opts.insert(makeTx([{ id: PID }])),
    }));
    const { scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { scheduleCreatedMonitor: jest.Mock };
    scheduleCreatedMonitor.mockResolvedValue({ id: "new" });
    const ok = await postBody({ name: "m", type: "http_request", target: "https://example.com", alertConfig: { enabled: true, notificationProviders: [PID.toUpperCase()] } });
    expect(ok.status).toBe(201);
    expect(values).toHaveBeenCalledWith([{ monitorId: "new", notificationProviderId: PID }]);
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (tx: unknown) => Promise<unknown> }) => ({
      ok: true,
      row: await opts.insert(makeTx([])),
    }));
    const bad = await postBody({ name: "m", type: "http_request", target: "https://example.com", alertConfig: { enabled: true, notificationProviders: [PID] } });
    expect(bad.status).toBe(400);
  });

  it.each([
    ["http_request", "https://example.com/check?token=ab${x}&y=1"],
    ["ping_host", "2606:4700:4700::1111"],
    ["port_check", "2606:4700:4700::1111"],
  ])("POST keeps a %s target exactly as sent (%s)", async (type, target) => {
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (tx: unknown) => Promise<unknown> }) => {
      const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) };
      await opts.insert(tx);
      return { ok: true, row: { newMonitor: { id: "new" }, enabled: true } };
    });
    dbSelect.mockReturnValue({ from: () => ({ where: async () => [], innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "new" }] }) }) }) });
    const { scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { scheduleCreatedMonitor: jest.Mock };
    scheduleCreatedMonitor.mockResolvedValue({ id: "new" });
    const config = type === "port_check" ? { port: 443, protocol: "tcp" } : {};
    const res = await postBody({ name: "m", type, target, config });
    expect(res.status).toBe(201);
    expect(insertMonitorRecord).toHaveBeenCalledWith(expect.objectContaining({ target }), expect.anything());
  });

  it("POST rejects a target longer than the column", async () => {
    const res = await postBody({ name: "m", type: "http_request", target: `https://example.com/${"a".repeat(2048)}` });
    expect(res.status).toBe(400);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("GET rejects a non-numeric or fractional page or limit with 400 (B6)", async () => {
    for (const query of ["page=abc", "limit=x", "page=1.5", "page=0", "limit=0", "page=-1"]) {
      const res = await GET(new Request(`http://localhost/api/monitors?${query}`));
      expect(res.status).toBe(400);
    }
  });
});

describe("POST with the AI endpoint preset", () => {
  const preset = { aiEndpoint: { model: "gpt-4o-mini", secretKey: "OPENAI_KEY" } };
  const create = (config: object = preset) =>
    POST(
      new NextRequest("http://localhost/api/monitors", {
        method: "POST",
        body: JSON.stringify({ name: "m", type: "http_request", target: "https://api.openai.com/v1/chat/completions", config }),
        headers: { "content-type": "application/json" },
      }),
    );
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
  const { requireAuthContext, isAuthError } = jest.requireMock("@/lib/auth-context") as { requireAuthContext: jest.Mock; isAuthError: jest.Mock };

  it("refuses a secret name that is not a secret of the caller's project before inserting", async () => {
    const res = await create(); // dbSelect default resolves no rows
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ details: "Secret OPENAI_KEY was not found in this project" });
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("refuses a preset combined with request fields", async () => {
    const res = await create({ ...preset, headers: { a: "b" } });
    expect(res.status).toBe(400);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("creates with a secret that exists in the caller's project", async () => {
    dbSelect.mockReturnValue({ from: () => ({ where: async () => [{ key: "OPENAI_KEY" }] }) });
    insertWithinPlanLimit.mockResolvedValue({ ok: true, row: { newMonitor: { id: "new-monitor" }, enabled: false } });
    await create();
    expect(insertWithinPlanLimit).toHaveBeenCalledTimes(1);
  });

  it("denies a viewer (and a viewer's CLI token) with 403 before any secret lookup", async () => {
    checkPermissionWithContext.mockReturnValue(false);
    requireAuthContext.mockResolvedValueOnce({ userId: "u", organizationId: "org-1", project: { id: "project-1", name: "P" }, isCliAuth: true });
    expect((await create()).status).toBe(403);
    expect(dbSelect).not.toHaveBeenCalled();
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("answers 401 without a session", async () => {
    requireAuthContext.mockRejectedValueOnce(Object.assign(new Error("Authentication required"), { status: 401 }));
    isAuthError.mockReturnValueOnce(true);
    const res = await create();
    expect(res.status).toBe(401);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });
});

describe("POST an MCP monitor", () => {
  const mcp = { auth: { type: "bearer", secretKey: "MCP_TOKEN" } };
  const create = (body: Record<string, unknown> = {}) =>
    POST(
      new NextRequest("http://localhost/api/monitors", {
        method: "POST",
        body: JSON.stringify({ name: "m", type: "mcp_server", target: "https://mcp.example.com/t/secret-path/mcp", config: { mcp }, ...body }),
        headers: { "content-type": "application/json" },
      }),
    );
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
  const { requireAuthContext, isAuthError } = jest.requireMock("@/lib/auth-context") as { requireAuthContext: jest.Mock; isAuthError: jest.Mock };
  const { logAuditEvent } = jest.requireMock("@/lib/audit-logger") as { logAuditEvent: jest.Mock };
  const { insertMonitorRecord, scheduleCreatedMonitor } = jest.requireMock("@/lib/monitor-service") as { insertMonitorRecord: jest.Mock; scheduleCreatedMonitor: jest.Mock };

  beforeEach(() => {
    checkPermissionWithContext.mockReturnValue(true);
    dbSelect.mockReturnValue({ from: () => ({ where: async () => [{ key: "MCP_TOKEN" }], innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "new" }] }) }) }) });
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (tx: unknown) => Promise<unknown> }) => {
      const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) };
      await opts.insert(tx);
      return { ok: true, row: { newMonitor: { id: "new" }, enabled: true } };
    });
    insertMonitorRecord.mockResolvedValue({ newMonitor: { id: "new" }, enabled: true });
    scheduleCreatedMonitor.mockResolvedValue({ id: "new" });
  });

  it("lets an editor create it, with MCP alert defaults, no forged worker state, and a host-only audit target", async () => {
    const res = await create({
      config: { mcp, mcpState: { lastCycleKey: "forged", baseline: { hash: "x", takenAt: "t", tools: [] } } },
      alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true },
    });
    expect(res.status).toBe(201);
    const input = insertMonitorRecord.mock.calls[0][0];
    expect(input.config).toEqual({ mcp });
    expect(input.alertConfig).toMatchObject({ failureThreshold: 2, incidentSeverity: "sev2", incidentEnabled: true, autoResolveIncident: true });
    const audit = logAuditEvent.mock.calls.find(([e]) => e.action === "monitor_created")![0];
    expect(audit.metadata).toMatchObject({ monitorType: "mcp_server", target: "mcp.example.com", referencedSecrets: ["MCP_TOKEN"], targetHost: "mcp.example.com" });
    expect(JSON.stringify(audit)).not.toContain("secret-path");
  });

  it("keeps explicit alert settings over the MCP defaults", async () => {
    await create({ alertConfig: { enabled: true, notificationProviders: [], failureThreshold: 5, incidentSeverity: "sev3", autoResolveIncident: false } });
    expect(insertMonitorRecord.mock.calls[0][0].alertConfig).toMatchObject({ failureThreshold: 5, incidentSeverity: "sev3", incidentEnabled: true, autoResolveIncident: false });
  });

  it.each([
    ["a private IP", "https://10.0.0.1/mcp"],
    ["loopback", "https://127.0.0.1/mcp"],
    ["cloud metadata", "https://169.254.169.254/mcp"],
    ["plain http", "http://mcp.example.com/mcp"],
    ["credentials", "https://u:p@mcp.example.com/mcp"],
  ])("rejects %s before inserting", async (_name, target) => {
    expect((await create({ target })).status).toBe(400);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("rejects a host that resolves to a private address", async () => {
    const { lookupBounded } = jest.requireMock("@/lib/sre/connectors/endpoint-policy") as { lookupBounded: jest.Mock };
    lookupBounded.mockResolvedValueOnce([{ address: "10.1.2.3", family: 4 }]);
    const res = await create({ target: "https://rebind.example.com/mcp" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid monitor target");
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("refuses a secret name that is not a secret of the caller's project", async () => {
    dbSelect.mockReturnValue({ from: () => ({ where: async () => [] }) });
    const res = await create();
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ details: "Secret MCP_TOKEN was not found in this project" });
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("refuses a secret login without monitor secret permission (403)", async () => {
    checkPermissionWithContext.mockImplementation((resource: string, action: string) => !(resource === "variable" && action === "view_secrets"));
    expect((await create()).status).toBe(403);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it.each([
    ["a viewer", {}],
    ["a viewer's CLI token", { isCliAuth: true }],
    ["a member of an organization pending deletion", { orgPendingDeletion: true }],
  ])("denies %s with 403 before any lookup", async (_name, extra) => {
    checkPermissionWithContext.mockReturnValue(false);
    requireAuthContext.mockResolvedValueOnce({ userId: "u", organizationId: "org-1", project: { id: "project-1", name: "P" }, isCliAuth: false, ...extra });
    expect((await create()).status).toBe(403);
    expect(dbSelect).not.toHaveBeenCalled();
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("answers 401 without a session", async () => {
    requireAuthContext.mockRejectedValueOnce(Object.assign(new Error("Authentication required"), { status: 401 }));
    isAuthError.mockReturnValueOnce(true);
    expect((await create()).status).toBe(401);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("creates in the caller's own organization and project, whatever ids the body names", async () => {
    await create({ projectId: "other-project", organizationId: "other-org" });
    expect(insertMonitorRecord.mock.calls[0][0]).toMatchObject({ projectId: "project-1", organizationId: "org-1" });
  });

  it("answers 403 when the plan's monitor cap is reached", async () => {
    insertWithinPlanLimit.mockResolvedValue({ ok: false, busy: false, check: { error: "Monitor limit reached", upgrade: true } });
    const res = await create();
    expect(res.status).toBe(403);
    expect(insertMonitorRecord).not.toHaveBeenCalled();
  });
});

describe("heartbeat monitors (B6, B7)", () => {
  const MONITOR = "00000000-0000-4000-8000-000000000003";
  const TOKEN = `hb_${"d".repeat(32)}`;
  const { insertMonitorRecord, scheduleCreatedMonitor, updateMonitorHandler } = jest.requireMock("@/lib/monitor-service") as {
    insertMonitorRecord: jest.Mock; scheduleCreatedMonitor: jest.Mock; updateMonitorHandler: jest.Mock;
  };
  const row = {
    id: MONITOR, type: "heartbeat", target: "", status: "pending", enabled: true, frequencyMinutes: 60, config: {}, createdAt: "2026-01-01T00:00:00.000Z",
    heartbeatTokenHash: "stored-hash", heartbeatTokenEncrypted: "stored-cipher", heartbeatState: { anchorAt: "2026-01-01T00:00:00.000Z" },
  };
  const create = (body: object) =>
    POST(new NextRequest("http://localhost/api/monitors", { method: "POST", body: JSON.stringify({ name: "Nightly", type: "heartbeat", ...body }), headers: { "content-type": "application/json" } }));
  const executor = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "project-1" }] }) }) }) };

  beforeEach(() => {
    (jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock }).checkPermissionWithContext.mockReturnValue(true);
    (jest.requireMock("@/lib/execution/trial-interval-response") as { trialIntervalErrorResponse: jest.Mock }).trialIntervalErrorResponse.mockResolvedValue(null);
    insertWithinPlanLimit.mockImplementation(async (opts: { insert: (e: unknown) => Promise<unknown> }) => ({ ok: true, row: await opts.insert(executor) }));
    insertMonitorRecord.mockResolvedValue({ newMonitor: row, enabled: true, heartbeatToken: TOKEN });
    scheduleCreatedMonitor.mockImplementation(async (m: unknown) => m);
    dbSelect.mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ id: MONITOR }] }) }), where: async () => [] }) });
  });

  it("creates a heartbeat with an empty target and the contract alert defaults, and returns the ping URL once", async () => {
    const res = await create({ frequencyMinutes: 1440, config: { heartbeat: { graceMinutes: 30 } } });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.heartbeat.pingUrl).toBe(`http://localhost/api/heartbeat/${TOKEN}`);
    expect(body.heartbeat.state).toBe("pending");
    const text = JSON.stringify(body);
    for (const leaked of ["heartbeatTokenHash", "heartbeatTokenEncrypted", "stored-hash", "stored-cipher", "heartbeatState"]) expect(text).not.toContain(leaked);
    const data = insertMonitorRecord.mock.calls[0][0];
    expect(data).toMatchObject({ type: "heartbeat", target: "", frequencyMinutes: 1440, config: { heartbeat: { graceMinutes: 30 } } });
    expect(data.alertConfig).toMatchObject({ failureThreshold: 1, recoveryThreshold: 1, incidentEnabled: true, incidentSeverity: "sev2", autoResolveIncident: true, warnings: { heartbeat_late: false } });
  });

  it("keeps a valid warning toggle and drops kinds from other monitor types", async () => {
    await create({ alertConfig: { enabled: false, notificationProviders: [], warnings: { heartbeat_late: true, made_up: true } } });
    expect(insertMonitorRecord.mock.calls[0][0].alertConfig.warnings).toEqual({ heartbeat_late: true });
  });

  it.each([[0], [44641]])("rejects interval %i", async (frequencyMinutes) => {
    expect((await create({ frequencyMinutes })).status).toBe(400);
    expect(insertMonitorRecord).not.toHaveBeenCalled();
  });

  it.each([[0], [1441]])("rejects grace %i", async (graceMinutes) => {
    expect((await create({ config: { heartbeat: { graceMinutes } } })).status).toBe(400);
  });

  it("rejects a non-empty target", async () => {
    const res = await create({ target: "https://example.com" });
    expect(res.status).toBe(400);
    expect(insertMonitorRecord).not.toHaveBeenCalled();
  });

  it("applies the plan's minimum interval and the monitor limit like any monitor", async () => {
    const { trialIntervalErrorResponse } = jest.requireMock("@/lib/execution/trial-interval-response") as { trialIntervalErrorResponse: jest.Mock };
    trialIntervalErrorResponse.mockResolvedValueOnce(Response.json({ error: "interval" }, { status: 403 }));
    expect((await create({ frequencyMinutes: 1 })).status).toBe(403);
    expect(trialIntervalErrorResponse).toHaveBeenCalledWith("org-1", 1, expect.any(String));
    insertWithinPlanLimit.mockResolvedValueOnce({ ok: false, check: { error: "Monitor limit reached", limit: 1 } });
    const limited = await create({});
    expect(limited.status).toBe(403);
    const { checkMonitorLimit } = jest.requireMock("@/lib/middleware/plan-enforcement") as { checkMonitorLimit: jest.Mock };
    expect(insertWithinPlanLimit).toHaveBeenLastCalledWith(expect.objectContaining({ resource: "monitors", check: checkMonitorLimit }));
  });

  it("applies the trial minimum to a cron heartbeat's shortest gap, not the sent interval", async () => {
    const { trialIntervalErrorResponse } = jest.requireMock("@/lib/execution/trial-interval-response") as { trialIntervalErrorResponse: jest.Mock };
    trialIntervalErrorResponse.mockResolvedValueOnce(Response.json({ error: "interval" }, { status: 400 }));
    const rejected = await create({ frequencyMinutes: 1440, config: { heartbeat: { cron: "* * * * *" } } });
    expect(rejected.status).toBe(400);
    expect(trialIntervalErrorResponse).toHaveBeenLastCalledWith("org-1", 1, expect.any(String));
    expect(insertMonitorRecord).not.toHaveBeenCalled();
    const allowed = await create({ frequencyMinutes: 1440, config: { heartbeat: { cron: "*/30 * * * *" } } });
    expect(allowed.status).toBe(201);
    expect(trialIntervalErrorResponse).toHaveBeenLastCalledWith("org-1", 30, "heartbeat");
  });

  it("collection PUT refuses a type change to heartbeat and never returns the token columns", async () => {
    dbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ ...row, organizationId: "org-1", projectId: "project-1", alertConfig: null }] }) }) });
    monitorResumeBlockedResponse.mockResolvedValue(null);
    const changed = await PUT(new NextRequest("http://localhost/api/monitors", { method: "PUT", body: JSON.stringify({ id: MONITOR, type: "http_request" }) }));
    expect(changed.status).toBe(400);
    expect(updateMonitorHandler).not.toHaveBeenCalled();
    updateMonitorHandler.mockResolvedValue(row);
    const ok = await PUT(new NextRequest("http://localhost/api/monitors", { method: "PUT", body: JSON.stringify({ id: MONITOR, frequencyMinutes: 10080 }) }));
    expect(ok.status).toBe(200);
    expect(JSON.stringify(await ok.json())).not.toMatch(/heartbeatToken|stored-hash|stored-cipher/);
  });

  it("GET lists heartbeat monitors with their summary and without the token columns", async () => {
    const { loadCreators } = jest.requireMock("@/lib/creators") as { loadCreators: jest.Mock };
    loadCreators.mockResolvedValue(() => ({}));
    let tagQuery = false;
    const builder: Record<string, unknown> = {
      from: () => builder, innerJoin: () => { tagQuery = true; return builder; }, where: () => builder, orderBy: () => builder, limit: () => builder,
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve(tagQuery ? [] : [row])),
    };
    dbSelect.mockReturnValue(builder);
    const res = await GET(new Request("http://localhost/api/monitors"));
    const body = await res.json();
    expect(body.data[0].heartbeat).toMatchObject({ state: "pending", graceMinutes: 12 });
    expect(body.data[0].inMaintenance).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/heartbeatToken|stored-hash|stored-cipher|heartbeatState/);
    mockInMaintenance.mockResolvedValueOnce(new Set([row.id]));
    tagQuery = false;
    const covered = await (await GET(new Request("http://localhost/api/monitors"))).json();
    expect(covered.data[0].inMaintenance).toBe(true);
  });
});

describe("cross-origin and body-size guards", () => {
  const { jsonRequest, declaredOversizeRequest, streamedOversizeRequest, SAME_ORIGIN, CROSS_ORIGIN } =
    jest.requireActual("@/lib/security/request-hardening.spec-helpers") as typeof import("@/lib/security/request-hardening.spec-helpers");
  // A private target fails validation, which proves the request got past both guards.
  const body = { name: "m", type: "http_request", target: "http://169.254.169.254/latest" };

  it("refuses a cross-origin cookie session with 403", async () => {
    const res = await POST(jsonRequest("/api/monitors", "POST", body, { origin: CROSS_ORIGIN }));
    expect(res.status).toBe(403);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });

  it("accepts a same-origin cookie session", async () => {
    const res = await POST(jsonRequest("/api/monitors", "POST", body, { origin: SAME_ORIGIN }));
    expect((await res.json()).error).toBe("Invalid monitor target");
  });

  it("does not apply the origin check to a CLI bearer token", async () => {
    const { requireAuthContext } = jest.requireMock("@/lib/auth-context") as { requireAuthContext: jest.Mock };
    requireAuthContext.mockResolvedValueOnce({ userId: "u", organizationId: "org-1", project: { id: "project-1", name: "P" }, isCliAuth: true });
    const res = await POST(jsonRequest("/api/monitors", "POST", body, { origin: CROSS_ORIGIN, authorization: "Bearer sck_live_x" }));
    expect((await res.json()).error).toBe("Invalid monitor target");
  });

  it.each([
    ["declared", declaredOversizeRequest],
    ["streamed", streamedOversizeRequest],
  ])("refuses a %s body over 1 MiB with 413", async (_kind, make) => {
    const res = await POST(make("/api/monitors", "POST", 1024 * 1024 + 1));
    expect(res.status).toBe(413);
  });
});
