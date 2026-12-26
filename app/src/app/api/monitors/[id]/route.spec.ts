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

const findFirst = jest.fn();
const update = jest.fn();
const transaction = jest.fn();
const select = jest.fn();

jest.mock("@/utils/db", () => ({
  db: { query: { monitors: { findFirst: (...args: unknown[]) => findFirst(...args) } }, update: (...args: unknown[]) => update(...args), select: (...args: unknown[]) => select(...args), transaction: (...args: unknown[]) => transaction(...args) },
}));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn().mockResolvedValue({
    userId: "user-1",
    organizationId: "org-1",
    project: { id: "project-1" },
  }),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn().mockReturnValue(true),
}));
jest.mock("@/lib/monitor-scheduler", () => ({
  scheduleMonitor: jest.fn(),
  deleteScheduledMonitor: jest.fn(),
}));
jest.mock("@/lib/monitor-schedule-reconcile", () => ({ reconcileMonitorSchedule: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const trialIntervalErrorResponse = jest.fn();
const monitorResumeBlockedResponse = jest.fn();
const freeMonitorErrorResponse = jest.fn();
jest.mock("@/lib/execution/trial-interval-response", () => ({
  trialIntervalErrorResponse: (...args: unknown[]) => trialIntervalErrorResponse(...args),
  monitorResumeBlockedResponse: (...args: unknown[]) => monitorResumeBlockedResponse(...args),
  freeMonitorErrorResponse: (...args: unknown[]) => freeMonitorErrorResponse(...args),
}));
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: jest.fn() }));
jest.mock("@/lib/queue", () => ({}));
jest.mock("@/lib/monitor-validation", () => ({
  validateMonitorConfiguration: jest.fn().mockReturnValue({ success: true }),
}));
jest.mock("@/lib/location-registry", () => ({
  // Browser-capable: EU only. Project may use all three regions.
  getWorkloadCapableLocationCodes: jest.fn().mockResolvedValue(["eu-central"]),
  getProjectAvailableLocationCodes: jest
    .fn()
    .mockResolvedValue(["eu-central", "us-east", "asia-pacific"]),
  getAllEnabledLocationCodes: jest.fn(),
  getDefaultLocationCodes: jest.fn(),
  getFirstDefaultLocationCode: jest.fn(),
  hasProjectLocationRestrictions: jest.fn(),
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR: "restricted",
}));
jest.mock("@/lib/worker-registry", () => ({ getActiveWorkerQueueNames: jest.fn() }));
const deleteMonitorWithContext = jest.fn();
jest.mock("@/lib/resource-deletion/monitor", () => ({ deleteMonitorWithContext: (...args: unknown[]) => deleteMonitorWithContext(...args) }));

import { NextRequest, NextResponse } from "next/server";
jest.mock("@/lib/sre/connectors/endpoint-policy", () => ({
  lookupBounded: jest.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));
import { DELETE, PATCH, PUT } from "./route";
import { reconcileMonitorSchedule } from "@/lib/monitor-schedule-reconcile";

const locationConfig = (locations: string[], enabled = true) => ({
  enabled,
  locations,
  threshold: 50,
  strategy: "majority",
});

const existing = (type: string, config: { locationConfig?: object; [key: string]: unknown } = {}) => ({
  id: "00000000-0000-4000-8000-000000000002",
  type,
  target: "https://example.com",
  projectId: "project-1",
  organizationId: "org-1",
  config,
});

const call = (
  handler: typeof PUT | typeof PATCH,
  method: "PUT" | "PATCH",
  body: object,
) =>
  handler(
    new NextRequest("http://localhost/api/monitors/00000000-0000-4000-8000-000000000002", {
      method,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000002" }) },
  );

describe("monitor update location validation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    monitorResumeBlockedResponse.mockResolvedValue(null);
    freeMonitorErrorResponse.mockResolvedValue(null);
    update.mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([]) }),
      }),
    });
  });

  it("PATCH rejects an unsupported synthetic selection and never writes", async () => {
    findFirst.mockResolvedValue(existing("synthetic_test"));
    const response = await call(PATCH, "PATCH", {
      config: { locationConfig: locationConfig(["eu-central", "us-east"]) },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("us-east"),
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("PATCH rejects codes outside the project", async () => {
    findFirst.mockResolvedValue(existing("website"));
    const response = await call(PATCH, "PATCH", {
      config: { locationConfig: locationConfig(["nowhere"]) },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Invalid location codes"),
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("PATCH leaves HTTP monitors on probe-only regions untouched", async () => {
    findFirst.mockResolvedValue(existing("website"));
    const response = await call(PATCH, "PATCH", {
      config: { locationConfig: locationConfig(["eu-central", "us-east", "asia-pacific"]) },
    });
    expect(response.status).not.toBe(400);
    expect(update).toHaveBeenCalled();
  });

  it("PATCH allows a status-only update on a synthetic monitor with a stale saved selection", async () => {
    findFirst.mockResolvedValue(
      existing("synthetic_test", { locationConfig: locationConfig(["us-east"]) }),
    );
    const response = await call(PATCH, "PATCH", { status: "paused" });
    expect(response.status).not.toBe(400);
  });

  it("PUT and PATCH refuse to resume a paused monitor when the organization has no plan", async () => {
    findFirst.mockResolvedValue(existing("website", { status: "paused" }));
    monitorResumeBlockedResponse.mockResolvedValue(Response.json({ error: "Active subscription required." }, { status: 402 }));
    for (const [handler, method] of [[PUT, "PUT"], [PATCH, "PATCH"]] as const) {
      const response = await call(handler, method, { enabled: true });
      expect(response.status).toBe(402);
    }
    expect(update).not.toHaveBeenCalled();
  });

  it("PUT rejects switching to synthetic while probe-only regions are selected", async () => {
    findFirst.mockResolvedValue(
      existing("website", { locationConfig: locationConfig(["us-east", "asia-pacific"]) }),
    );
    const response = await call(PUT, "PUT", { type: "synthetic_test" });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Browser checks are not available in"),
    });
    expect(update).not.toHaveBeenCalled();
  });

  // The edit form resends the saved selection with a rename: both handlers must save it (200), not only skip the 400.
  async function resendSaved(stored: ReturnType<typeof existing>) {
    const saved = { ...stored, name: "Renamed" };
    const returning = { set: () => ({ where: () => ({ returning: async () => [saved] }) }) };
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({ update: () => returning }));
    update.mockReturnValue(returning);
    findFirst.mockResolvedValue(stored);
    for (const [handler, method] of [[PUT, "PUT"], [PATCH, "PATCH"]] as const) {
      const response = await call(handler, method, { name: "Renamed", config: { locationConfig: stored.config.locationConfig } });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ name: "Renamed", config: { locationConfig: stored.config.locationConfig } });
    }
  }

  it("PUT and PATCH let an edit form resend a saved selection that has since gone out of the project", async () => {
    await resendSaved(existing("website", { locationConfig: locationConfig(["retired-region"]) }));
  });

  it("PUT and PATCH let an edit form resend a synthetic selection whose region lost browser support", async () => {
    await resendSaved(existing("synthetic_test", { testId: "00000000-0000-4000-8000-000000000009", locationConfig: locationConfig(["us-east"]) }));
  });

  it("PATCH still checks a changed selection", async () => {
    findFirst.mockResolvedValue(existing("website", { locationConfig: locationConfig(["eu-central"]) }));
    const response = await call(PATCH, "PATCH", { config: { locationConfig: locationConfig(["retired-region"]) } });
    expect(response.status).toBe(400);
  });

  it("PUT ignores an inert disabled location config", async () => {
    findFirst.mockResolvedValue(existing("synthetic_test"));
    const response = await call(PUT, "PUT", {
      config: { locationConfig: locationConfig(["us-east"], false) },
    });
    expect(response.status).not.toBe(400);
  });
});

describe("a monitor saved with SSL Check on an http:// target", () => {
  const { validateMonitorConfiguration } = jest.requireMock("@/lib/monitor-validation");
  beforeEach(() => {
    jest.clearAllMocks();
    monitorResumeBlockedResponse.mockResolvedValue(null);
    validateMonitorConfiguration.mockImplementation(jest.requireActual("@/lib/monitor-validation").validateMonitorConfiguration);
  });
  afterEach(() => validateMonitorConfiguration.mockReset().mockReturnValue({ success: true }));

  const stored = { ...existing("website", { enableSslCheck: true }), target: "http://example.com" };
  const saves = () => {
    const returning = { set: () => ({ where: () => ({ returning: async () => [{ ...stored, name: "Renamed" }] }) }) };
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({ update: () => returning }));
    update.mockReturnValue(returning);
  };

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s keeps it editable, alone or with its settings resent", async (method, handler) => {
    saves();
    findFirst.mockResolvedValue(stored);
    for (const body of [{ name: "Renamed" }, { name: "Renamed", target: stored.target, config: stored.config }]) {
      expect((await call(handler, method, body)).status).toBe(200);
    }
  });

  const stillThere = () => ({ from: () => ({ where: async () => [{ id: stored.id }] }) });

  it("PUT answers 409 when the target changed while it turned SSL Check on", async () => {
    findFirst.mockResolvedValue({ ...stored, target: "https://example.com", config: { enableSslCheck: false } });
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({ update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }), select: stillThere }));
    expect((await call(PUT, "PUT", { config: { enableSslCheck: true } })).status).toBe(409);
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s answers 409 when the target changed while it made another type a website with SSL Check on", async (method, handler) => {
    findFirst.mockResolvedValue({ ...existing("http_request", {}), target: "https://example.com" });
    const nothingMatched = { set: () => ({ where: () => ({ returning: async () => [] }) }) };
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({ update: () => nothingMatched, select: stillThere }));
    update.mockReturnValue(nothingMatched);
    select.mockImplementation(stillThere);
    expect((await call(handler, method, { type: "website", config: { enableSslCheck: true } })).status).toBe(409);
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s refuses to turn SSL Check on for it, or to move an https:// monitor to http://", async (method, handler) => {
    findFirst.mockResolvedValue({ ...stored, config: { enableSslCheck: false } });
    const turnedOn = await call(handler, method, { config: { enableSslCheck: true } });
    findFirst.mockResolvedValue({ ...stored, target: "https://example.com" });
    const moved = await call(handler, method, { target: "http://example.com" });
    for (const response of [turnedOn, moved]) {
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ details: expect.stringContaining("needs an https:// target") });
    }
    expect(update).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});

it("PATCH applies CLI fields and refreshes the scheduler payload", async () => {
  jest.clearAllMocks();
  const original = { ...existing("http_request", { method: "GET", timeout: 30 }), frequencyMinutes: 5, enabled: true, status: "up", scheduledJobId: "old" };
  findFirst.mockResolvedValue(original);
  const changes = { target: "https://updated.example", type: "http_request", frequencyMinutes: 10, enabled: true, config: { method: "HEAD" } };
  const saved = { ...original, ...changes, config: { ...original.config, ...changes.config } };
  update.mockReturnValue({ set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn().mockResolvedValue([saved]) });
  const response = await call(PATCH, "PATCH", changes);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject(saved);
  expect(reconcileMonitorSchedule).toHaveBeenCalledWith(original.id, "project-1");
});

describe("malformed monitor id versus permission", () => {
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as {
    checkPermissionWithContext: jest.Mock;
  };
  const malformed = { params: Promise.resolve({ id: "not-a-uuid" }) };
  const url = "http://localhost/api/monitors/not-a-uuid";

  afterEach(() => checkPermissionWithContext.mockReturnValue(true));

  it("answers 403 to a caller without permission, as it does for a well-formed id", async () => {
    checkPermissionWithContext.mockReturnValue(false);
    const response = await DELETE(new NextRequest(url, { method: "DELETE" }), malformed);
    expect(response.status).toBe(403);
  });

  it("answers 404 to a permitted caller, without a database error", async () => {
    checkPermissionWithContext.mockReturnValue(true);
    const response = await DELETE(new NextRequest(url, { method: "DELETE" }), malformed);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Monitor not found" });
  });
});

describe("monitor PUT reschedule policy", () => {
  const stored = {
    ...existing("http_request", { timeoutSeconds: 30, alertChannels: ["a"] }),
    status: "up",
    enabled: true,
    frequencyMinutes: 5,
    scheduledJobId: "sched-1",
    alertConfig: null,
  };

  function updateReturns(config: object) {
    // PUT writes inside a transaction; hand the callback a tx whose update returns the new row.
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({
        update: () => ({
          set: () => ({ where: () => ({ returning: async () => [{ ...stored, config }] }) }),
        }),
      }),
    );
    update.mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ ...stored, config }]),
        }),
      }),
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    findFirst.mockResolvedValue(stored);
    (reconcileMonitorSchedule as jest.Mock).mockResolvedValue(undefined);
  });

  it("keeps the schedule when only alert channels change", async () => {
    updateReturns({ timeoutSeconds: 30, alertChannels: ["a", "b"] });
    const response = await call(PUT, "PUT", { config: { timeoutSeconds: 30, alertChannels: ["a", "b"] } });
    expect(response.status).toBe(200);
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });

  it("reschedules when a check setting changes", async () => {
    updateReturns({ timeoutSeconds: 10, alertChannels: ["a"] });
    const response = await call(PUT, "PUT", { config: { timeoutSeconds: 10, alertChannels: ["a"] } });
    expect(response.status).toBe(200);
    expect(reconcileMonitorSchedule).toHaveBeenCalledTimes(1);
  });

  it("repairs a schedule left unscheduled by an earlier failure even when nothing else changed", async () => {
    findFirst.mockResolvedValue({ ...stored, scheduledJobId: null });
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({ update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ ...stored, scheduledJobId: null }] }) }) }) }),
    );
    const response = await call(PUT, "PUT", { name: "same" });
    expect(response.status).toBe(200);
    expect(reconcileMonitorSchedule).toHaveBeenCalledTimes(1);
  });

  it("does not reconcile for an up to down status change alone", async () => {
    findFirst.mockResolvedValue(stored);
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({ update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ ...stored, status: "down" }] }) }) }) }),
    );
    expect((await call(PUT, "PUT", { name: "renamed" })).status).toBe(200);
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });

  it("answers 503, keeping the saved row, when the schedule cannot be updated", async () => {
    updateReturns({ timeoutSeconds: 10 });
    (reconcileMonitorSchedule as jest.Mock).mockRejectedValue(new Error("redis down"));
    const response = await call(PUT, "PUT", { config: { timeoutSeconds: 10 } });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: expect.stringContaining("Retry the request") });
    expect(transaction).toHaveBeenCalled();
  });
});

describe("trial check interval on monitor updates", () => {
  const stored = { ...existing("http_request", { timeoutSeconds: 30 }), status: "up", frequencyMinutes: 5, scheduledJobId: "sched-1", alertConfig: null };
  const tooFast = () => NextResponse.json({ error: "Check interval too short for a trial" }, { status: 400 });

  beforeEach(() => {
    jest.clearAllMocks();
    findFirst.mockResolvedValue(stored);
    trialIntervalErrorResponse.mockResolvedValue(null);
    monitorResumeBlockedResponse.mockResolvedValue(null);
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s refuses a faster interval than the trial allows and writes nothing", async (method, handler) => {
    trialIntervalErrorResponse.mockResolvedValueOnce(tooFast());
    const response = await call(handler, method, { frequencyMinutes: 1 });
    expect(response.status).toBe(400);
    expect(trialIntervalErrorResponse).toHaveBeenCalledWith("org-1", 1, expect.any(String));
    expect(update).not.toHaveBeenCalled();
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s does not check the interval when it is not being changed", async (method, handler) => {
    await call(handler, method, { name: "Renamed" });
    expect(trialIntervalErrorResponse).not.toHaveBeenCalled();
  });
});

describe("monitor DELETE status mapping", () => {
  const url = "http://localhost/api/monitors/00000000-0000-4000-8000-000000000002";
  const del = () => DELETE(new NextRequest(url, { method: "DELETE" }), { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000002" }) });
  beforeEach(() => jest.requireMock("@/lib/rbac/middleware").checkPermissionWithContext.mockReturnValue(true));

  it("answers 404 when the monitor is not found", async () => {
    deleteMonitorWithContext.mockResolvedValue({ success: false, error: "Monitor not found or access denied" });
    expect((await del()).status).toBe(404);
  });

  it("answers 500, never 409, for any other failure", async () => {
    deleteMonitorWithContext.mockResolvedValue({ success: false, error: "monitor still active" });
    expect((await del()).status).toBe(500);
  });
});
