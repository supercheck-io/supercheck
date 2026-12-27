/** @jest-environment node */

const findFirst = jest.fn();
const testsFindFirst = jest.fn();
const update = jest.fn();
const transaction = jest.fn();
const dbSelect = jest.fn();

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      monitors: { findFirst: (...a: unknown[]) => findFirst(...a) },
      tests: { findFirst: (...a: unknown[]) => testsFindFirst(...a) },
    },
    update: (...a: unknown[]) => update(...a),
    select: (...a: unknown[]) => dbSelect(...a),
    transaction: (...a: unknown[]) => transaction(...a),
  },
}));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn().mockResolvedValue({ userId: "user-1", organizationId: "org-1", project: { id: "project-1" } }),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn().mockReturnValue(true) }));
jest.mock("@/lib/monitor-scheduler", () => ({ scheduleMonitor: jest.fn().mockResolvedValue("s"), deleteScheduledMonitor: jest.fn() }));
jest.mock("@/lib/monitor-schedule-reconcile", () => ({ reconcileMonitorSchedule: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
// A resume writes under the plan-limit lock; here the write just runs on the mocked transaction.
jest.mock("@/lib/middleware/plan-enforcement", () => ({
  ...jest.requireActual("@/lib/middleware/plan-enforcement"),
  withResumeWithinPlan: async (_o: string, _r: string, _id: string, write: (tx: unknown) => Promise<unknown>) => {
    const { db } = jest.requireMock("@/utils/db");
    return { ok: true, value: await db.transaction(write) };
  },
}));
jest.mock("@/lib/execution/trial-interval-response", () => ({
  trialIntervalErrorResponse: jest.fn().mockResolvedValue(null),
  monitorResumeBlockedResponse: jest.fn().mockResolvedValue(null),
  freeMonitorErrorResponse: jest.fn().mockResolvedValue(null),
}));
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: jest.fn() }));
// The SQL merge of worker keys is covered in monitor-write.spec.ts and monitor-service.db.spec.ts; here the written config is inspected as an object.
jest.mock("@/lib/monitor-write", () => ({ ...jest.requireActual("@/lib/monitor-write"), configKeepingWorkerKeys: (config: unknown) => config, assertAgentMonitorRunnable: jest.fn() }));
jest.mock("@/lib/queue", () => ({ addMonitorExecutionJobToQueue: jest.fn() }));
jest.mock("@/lib/location-registry", () => ({
  getWorkloadCapableLocationCodes: jest.fn().mockResolvedValue(["eu-central"]),
  getProjectAvailableLocationCodes: jest.fn().mockResolvedValue(["eu-central"]),
  getAllEnabledLocationCodes: jest.fn(),
  getDefaultLocationCodes: jest.fn(),
  getFirstDefaultLocationCode: jest.fn(),
  hasProjectLocationRestrictions: jest.fn(),
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR: "restricted",
}));
jest.mock("@/lib/worker-registry", () => ({ getActiveWorkerQueueNames: jest.fn() }));

import { NextRequest } from "next/server";
import { PATCH, PUT } from "./route";
import { assertAgentMonitorRunnable } from "@/lib/monitor-write";
import { ExecutionQueueError } from "@/lib/execution-errors";

const ID = "00000000-0000-4000-8000-000000000002";
const stored = {
  id: ID,
  type: "http_request",
  target: "https://example.com",
  projectId: "project-1",
  organizationId: "org-1",
  frequencyMinutes: 5,
  enabled: true,
  status: "up",
  scheduledJobId: "s",
  config: { timeoutSeconds: 30, aggregatedAlertState: { n: 4 }, sslLastCheckedAt: "t", sslCertificate: { valid: true }, sslAlertState: { id: "w" } },
  alertConfig: null,
};
const call = (handler: typeof PUT | typeof PATCH, method: string, body: object) =>
  handler(new NextRequest(`http://localhost/api/monitors/${ID}`, { method, body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: ID }),
  });

let set: jest.Mock;
let txInsertValues: jest.Mock;
let txDeleteWhere: jest.Mock;
let providerRows: { id: string }[];
beforeEach(() => {
  jest.clearAllMocks();
  findFirst.mockResolvedValue(stored);
  testsFindFirst.mockResolvedValue({ id: "t", title: "T" });
  providerRows = [];
  txDeleteWhere = jest.fn().mockResolvedValue(undefined);
  txInsertValues = jest.fn().mockReturnValue({ onConflictDoNothing: jest.fn() });
  set = jest.fn().mockReturnValue({ where: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([stored]) }) });
  update.mockReturnValue({ set });
  transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
    cb({
      update: () => ({ set }),
      select: () => ({ from: () => ({ where: async () => providerRows }) }),
      delete: () => ({ where: txDeleteWhere }),
      insert: () => ({ values: txInsertValues }),
    }),
  );
});

const payload = () => set.mock.calls[0][0] as Record<string, unknown>;

describe("monitor PUT write boundary", () => {
  it("does not let the body move a monitor to another tenant (c7)", async () => {
    await call(PUT, "PUT", { name: "x", projectId: "00000000-0000-4000-8000-0000000000b1", organizationId: "00000000-0000-4000-8000-0000000000b2", createdByUserId: "00000000-0000-4000-8000-0000000000b3", scheduledJobId: "z" });
    const p = payload();
    expect(p).toMatchObject({ name: "x" });
    for (const k of ["projectId", "organizationId", "createdByUserId", "scheduledJobId", "id"]) expect(p).not.toHaveProperty(k);
  });

  it.each(["", "   ", "x".repeat(256)])("rejects a blank or over-long name %j without writing", async (name) => {
    const res = await call(PUT, "PUT", { name });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects an invalid method or status-code list on update", async () => {
    expect((await call(PUT, "PUT", { config: { method: "FOO" } })).status).toBe(400);
    expect((await call(PUT, "PUT", { config: { expectedStatusCodes: "abc" } })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s saves an edit that sends a legacy target back unchanged, but not another target with credentials", async (method, handler) => {
    const target = "https://user:pass@example.com/";
    findFirst.mockResolvedValue({ ...stored, target });
    expect((await call(handler, method, { name: "Renamed", target })).status).toBe(200);
    expect(payload()).toMatchObject({ name: "Renamed" });
    set.mockClear();
    expect((await call(handler, method, { target: "https://user:other@example.com/" })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("keeps worker-owned config keys when a patch nulls or forges them", async () => {
    findFirst.mockResolvedValue({
      ...stored,
      config: { ...stored.config, enableSslCheck: true },
      alertConfig: { enabled: true, alertOnSslExpiration: true },
    });
    await call(PATCH, "PATCH", { config: { timeoutSeconds: 10, sslAlertState: null, aggregatedAlertState: { n: 99 }, sslCertificate: null } });
    expect(payload().config as Record<string, unknown>).toMatchObject({
      timeoutSeconds: 10,
      aggregatedAlertState: { n: 4 },
      sslAlertState: { id: "w" },
      sslCertificate: { valid: true },
    });
  });

  it("keeps worker-owned config keys when config is replaced (c2)", async () => {
    await call(PUT, "PUT", { config: { timeoutSeconds: 10 } });
    expect((payload().config as Record<string, unknown>)).toMatchObject({ timeoutSeconds: 10, aggregatedAlertState: { n: 4 }, sslLastCheckedAt: "t", sslCertificate: { valid: true }, sslAlertState: { id: "w" } });
  });

  it("resuming with status alone also re-enables the monitor (c6)", async () => {
    findFirst.mockResolvedValue({ ...stored, enabled: false, status: "paused" });
    await call(PUT, "PUT", { status: "up" });
    expect(payload()).toMatchObject({ status: "up", enabled: true });
  });

  it("refuses a synthetic testId from another project (c8)", async () => {
    findFirst.mockResolvedValue({ ...stored, type: "synthetic_test", config: { testId: "00000000-0000-4000-8000-000000000009" } });
    testsFindFirst.mockResolvedValue(undefined);
    const res = await call(PUT, "PUT", { config: { testId: "00000000-0000-4000-8000-0000000000aa" } });
    expect(res.status).toBe(404);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s keeps a synthetic monitor's target equal to its test", async (method, handler) => {
    const [oldTest, newTest] = ["00000000-0000-4000-8000-000000000009", "00000000-0000-4000-8000-0000000000aa"];
    findFirst.mockResolvedValue({ ...stored, type: "synthetic_test", target: oldTest, config: { testId: oldTest } });
    expect((await call(handler, method, { config: { testId: newTest } })).status).toBe(200);
    expect(payload()).toMatchObject({ target: newTest, config: { testId: newTest } });
    set.mockClear();
    expect((await call(handler, method, { target: "https://example.com" })).status).toBe(200);
    expect(payload()).toMatchObject({ target: oldTest });
    set.mockClear();
    expect((await call(handler, method, { name: "Renamed" })).status).toBe(200);
    expect(payload()).not.toHaveProperty("target", newTest);
  });

  it("defaults alertOnRecovery to true like create does (c11)", async () => {
    providerRows = [{ id: "00000000-0000-4000-8000-0000000000c1" }];
    await call(PUT, "PUT", { alertConfig: { enabled: true, notificationProviders: ["00000000-0000-4000-8000-0000000000c1"], alertOnFailure: true } });
    expect(payload().alertConfig).toMatchObject({ alertOnRecovery: true });
  });

  it("PUT without alertOnRecovery keeps a stored false (pull then deploy round trip)", async () => {
    findFirst.mockResolvedValue({
      ...stored,
      alertConfig: { enabled: true, notificationProviders: ["00000000-0000-4000-8000-0000000000c1"], alertOnFailure: true, alertOnRecovery: false, alertOnSslExpiration: true, failureThreshold: 3, recoveryThreshold: 2, customMessage: "m" },
    });
    providerRows = [{ id: "00000000-0000-4000-8000-0000000000c1" }];
    await call(PUT, "PUT", { alertConfig: { enabled: true, notificationProviders: ["00000000-0000-4000-8000-0000000000c1"] } });
    expect(payload().alertConfig).toMatchObject({ alertOnRecovery: false, alertOnSslExpiration: true, failureThreshold: 3, recoveryThreshold: 2, customMessage: "m" });
  });

  it("PUT keeps a stored enabled=true when alertConfig omits enabled", async () => {
    findFirst.mockResolvedValue({ ...stored, alertConfig: { enabled: true, notificationProviders: ["00000000-0000-4000-8000-0000000000c1"], alertOnFailure: true } });
    providerRows = [{ id: "00000000-0000-4000-8000-0000000000c1" }];
    await call(PUT, "PUT", { alertConfig: { notificationProviders: ["00000000-0000-4000-8000-0000000000c1"] } });
    expect(payload().alertConfig).toMatchObject({ enabled: true });
  });

  it("rejects a malformed provider id before any database access", async () => {
    const res = await call(PUT, "PUT", { alertConfig: { enabled: true, notificationProviders: ["not-a-uuid"], alertOnFailure: true } });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([{ status: "bogus" }, { type: "bogus" }])("rejects a value outside the allowed set with 400, not a database error: %j", async (body) => {
    expect((await call(PUT, "PUT", body)).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ["PUT", PUT, "maintenance"],
    ["PUT", PUT, "error"],
    ["PATCH", PATCH, "maintenance"],
    ["PATCH", PATCH, "error"],
  ] as const)("%s rejects the system-set status %s", async (method, handler, status) => {
    expect((await call(handler, method, { status })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([{ status: "paused", enabled: true }, { status: "up", enabled: false }])("rejects disagreeing %j", async (body) => {
    expect((await call(PUT, "PUT", body)).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects config null instead of wiping the stored config", async () => {
    expect((await call(PUT, "PUT", { config: null })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([2.5, -1, 0, 1000])("rejects failureThreshold %p (c16)", async (failureThreshold) => {
    const res = await call(PUT, "PUT", { alertConfig: { enabled: false, notificationProviders: [], failureThreshold } });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects assertion keys the worker never evaluates (c15)", async () => {
    const res = await call(PUT, "PUT", { config: { responseBodyJsonPath: { path: "$.a", expectedValue: 1 } } });
    expect(res.status).toBe(400);
  });
});

describe("switching to a synthetic monitor re-checks the stored testId", () => {
  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s refuses a stored foreign testId", async (method, handler) => {
    findFirst.mockResolvedValue({ ...stored, config: { testId: "00000000-0000-4000-8000-0000000000aa" } });
    testsFindFirst.mockResolvedValue(undefined);
    const res = await call(handler, method, { type: "synthetic_test" });
    expect(res.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });
});

it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s rejects a non-string description", async (method, handler) => {
  expect((await call(handler, method, { description: 5 })).status).toBe(400);
  expect(update).not.toHaveBeenCalled();
});

it("PUT resends a stored mixed legacy location list unchanged without a 400", async () => {
  const legacy = { ...stored.config, locationConfig: { enabled: true, locations: ["eu-central", 5] } };
  findFirst.mockResolvedValue({ ...stored, config: legacy });
  expect((await call(PUT, "PUT", { config: legacy })).status).toBe(200);
});

it("PATCH checks the Free plan against the merged locations, not only the part that was sent", async () => {
  const { freeMonitorErrorResponse } = jest.requireMock("@/lib/execution/trial-interval-response");
  findFirst.mockResolvedValue({ ...stored, config: { ...stored.config, locationConfig: { enabled: true, locations: ["eu-central"] } } });
  await call(PATCH, "PATCH", { config: { locationConfig: { locations: ["eu-central", "us-east"] } } });
  expect(freeMonitorErrorResponse).toHaveBeenLastCalledWith("org-1", expect.objectContaining({
    config: expect.objectContaining({ locationConfig: { enabled: true, locations: ["eu-central", "us-east"] } }),
  }));
});

it("PATCH with part of the config keeps working for a synthetic monitor with a legacy location string", async () => {
  findFirst.mockResolvedValue({ ...stored, type: "synthetic_test", target: "00000000-0000-4000-8000-0000000000aa", config: { ...stored.config, testId: "00000000-0000-4000-8000-0000000000aa", locationConfig: { enabled: true, locations: "eu-central" } } });
  testsFindFirst.mockResolvedValue({ id: "00000000-0000-4000-8000-0000000000aa", projectId: stored.projectId, type: "browser" });
  expect((await call(PATCH, "PATCH", { config: { timeoutSeconds: 30 } })).status).not.toBe(500);
});

it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s renames a monitor whose stored locations are a legacy string", async (method, handler) => {
  findFirst.mockResolvedValue({ ...stored, config: { ...stored.config, locationConfig: { enabled: true, locations: "eu-central" } } });
  expect((await call(handler, method, { name: "Renamed" })).status).toBe(200);
});

it("a stored legacy assertion key does not block an unrelated edit", async () => {
  findFirst.mockResolvedValue({ ...stored, config: { ...stored.config, checkExpiration: true } });
  expect((await call(PATCH, "PATCH", { enabled: false })).status).toBe(200);
});

describe("monitor PATCH config merge patch", () => {
  const withConfig = (config: object) => findFirst.mockResolvedValue({ ...stored, config: { ...stored.config, ...config } });

  it("merges objects recursively and keeps untouched keys", async () => {
    withConfig({ method: "GET", auth: { type: "basic", username: "u", password: "p" } });
    expect((await call(PATCH, "PATCH", { config: { auth: { username: "v" } } })).status).toBe(200);
    expect(payload().config).toMatchObject({
      timeoutSeconds: 30,
      method: "GET",
      auth: { type: "basic", username: "v", password: "p" },
      aggregatedAlertState: { n: 4 },
    });
  });

  it("replaces arrays instead of merging them", async () => {
    withConfig({ regions: ["a", "b", "c"] });
    await call(PATCH, "PATCH", { config: { regions: ["d"] } });
    expect((payload().config as { regions: string[] }).regions).toEqual(["d"]);
  });

  it("deletes a key sent as null, nested or top level", async () => {
    withConfig({ method: "POST", auth: { type: "bearer", token: "t" } });
    await call(PATCH, "PATCH", { config: { method: null, auth: { token: null } } });
    const config = payload().config as Record<string, unknown>;
    expect(config).not.toHaveProperty("method");
    expect(config.auth).toEqual({ type: "bearer" });
    expect(config.timeoutSeconds).toBe(30);
  });

  it("cannot forge worker-owned keys through a patch", async () => {
    await call(PATCH, "PATCH", { config: { aggregatedAlertState: { n: 999 } } });
    expect((payload().config as Record<string, unknown>).aggregatedAlertState).toEqual({ n: 4 });
  });

  it("validates the merged result and rejects a null or non-object config", async () => {
    expect((await call(PATCH, "PATCH", { config: { method: "FOO" } })).status).toBe(400);
    expect((await call(PATCH, "PATCH", { config: null })).status).toBe(400);
    expect((await call(PATCH, "PATCH", { config: "x" })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("PUT still replaces the whole config", async () => {
    withConfig({ method: "POST", regions: ["a"] });
    await call(PUT, "PUT", { config: { timeoutSeconds: 10 } });
    const config = payload().config as Record<string, unknown>;
    expect(config).not.toHaveProperty("method");
    expect(config).not.toHaveProperty("regions");
  });
});

describe("monitor PATCH alertConfig (c12)", () => {
  it("replaces the delivery rows when providers change", async () => {
    providerRows = [{ id: "00000000-0000-4000-8000-0000000000c1" }];
    const res = await call(PATCH, "PATCH", { alertConfig: { enabled: true, notificationProviders: ["00000000-0000-4000-8000-0000000000c1"] } });
    expect(res.status).toBe(200);
    expect(txInsertValues).toHaveBeenCalledWith([{ monitorId: ID, notificationProviderId: "00000000-0000-4000-8000-0000000000c1" }]);
  });

  it("rejects providers outside the project and writes nothing", async () => {
    providerRows = [];
    const res = await call(PATCH, "PATCH", { alertConfig: { enabled: true, notificationProviders: ["foreign"] } });
    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses an enabled alert config with no channel", async () => {
    const res = await call(PATCH, "PATCH", { alertConfig: { enabled: true, notificationProviders: [], incidentEnabled: false } });
    expect(res.status).toBe(400);
  });

  it.each([null, false, 0, ""])("rejects a non-object alertConfig %p instead of ignoring it", async (alertConfig) => {
    const res = await call(PATCH, "PATCH", { alertConfig } as never);
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("allows an enabled alert config with no channel while incidents are on", async () => {
    const res = await call(PATCH, "PATCH", { alertConfig: { enabled: true, notificationProviders: [], incidentEnabled: true } });
    expect(res.status).toBe(200);
  });
});

describe("cron heartbeats and the trial minimum interval", () => {
  const trial = () => (jest.requireMock("@/lib/execution/trial-interval-response") as { trialIntervalErrorResponse: jest.Mock }).trialIntervalErrorResponse;
  const heartbeat = { ...stored, type: "heartbeat", target: "", frequencyMinutes: 1440, config: { heartbeat: { cron: "0 2 * * *" } } };
  beforeEach(() => {
    findFirst.mockResolvedValue(heartbeat);
    trial().mockClear();
  });
  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s checks the new schedule's shortest gap and stops on a violation", async (method, handler) => {
    trial().mockResolvedValueOnce(Response.json({ error: "interval" }, { status: 400 }));
    const res = await call(handler, method, { config: { heartbeat: { cron: "* * * * *" } } });
    expect(res.status).toBe(400);
    expect(trial()).toHaveBeenCalledWith("org-1", 1, "heartbeat");
    expect(set).not.toHaveBeenCalled();
  });
  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s lets an allowed schedule through", async (method, handler) => {
    const res = await call(handler, method, { config: { heartbeat: { cron: "*/30 * * * *" } } });
    expect(res.status).toBe(200);
    expect(trial()).toHaveBeenCalledWith("org-1", 30, "heartbeat");
  });
  it("PUT stores the interval derived from the cron, not the placeholder the edit form sends", async () => {
    await call(PUT, "PUT", { config: { heartbeat: { cron: "0 2 * * *" } }, frequencyMinutes: 5 });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ frequencyMinutes: 1440 }));
  });
  it("a rename that touches neither the interval nor the config is not checked", async () => {
    await call(PATCH, "PATCH", { name: "Renamed" });
    expect(trial()).not.toHaveBeenCalled();
  });
});

describe("synthetic monitors keep the 5-minute minimum", () => {
  const synthetic = { ...stored, type: "synthetic_test", config: { testId: "t" } };
  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s rejects a 1-minute synthetic frequency", async (method, handler) => {
    findFirst.mockResolvedValue(synthetic);
    const res = await call(handler, method, { frequencyMinutes: 1 });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });
  it("PUT rejects switching a 1-minute monitor to synthetic", async () => {
    findFirst.mockResolvedValue({ ...stored, frequencyMinutes: 1 });
    const res = await call(PUT, "PUT", { type: "synthetic_test", config: { testId: "t" } });
    expect(res.status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });
  it.each([
    ["PATCH", PATCH, { enabled: false }],
    ["PUT", PUT, { name: "renamed" }],
    // The edit form and `supercheck deploy` always send the type.
    ["PATCH", PATCH, { name: "renamed", type: "synthetic_test" }],
    ["PUT", PUT, { name: "renamed", type: "synthetic_test", frequencyMinutes: 1 }],
  ] as const)(
    "%s still pauses or renames a legacy sub-5-minute synthetic monitor",
    async (method, handler, body) => {
      findFirst.mockResolvedValue({ ...synthetic, frequencyMinutes: 1 });
      const res = await call(handler, method, body);
      expect(await res.json()).not.toMatchObject({ error: "Invalid frequency" });
    },
  );
  it("still allows 1 minute for non-synthetic monitors", async () => {
    const res = await call(PATCH, "PATCH", { frequencyMinutes: 1 });
    expect(res.status).not.toBe(400);
  });

  describe("target address policy", () => {
    it("rejects a changed private target on PUT and PATCH", async () => {
      expect((await call(PUT, "PUT", { target: "http://169.254.169.254/latest" })).status).toBe(400);
      expect((await call(PATCH, "PATCH", { target: "http://10.0.0.5" })).status).toBe(400);
    });

    it("does not revalidate an unchanged target, even an internal one, so the monitor stays editable", async () => {
      findFirst.mockResolvedValue({ ...stored, target: "http://10.0.0.5/health" });
      const put = await call(PUT, "PUT", { target: "http://10.0.0.5/health", frequencyMinutes: 10 });
      expect(put.status).toBe(200);
    expect(payload()).toMatchObject({ frequencyMinutes: 10 });
    set.mockClear();
      const patch = await call(PATCH, "PATCH", { target: "http://10.0.0.5/health", type: "http_request" });
      expect(patch.status).toBe(200);
    expect(payload()).toMatchObject({ type: "http_request" });
    });
  });
});

describe("alertConfig, delivery rows, credentials, frequency and timeout on update", () => {
  const PROVIDER = "00000000-0000-4000-8000-0000000000aa";

  it("PUT alertConfig null clears the delivery rows in the same transaction (B2)", async () => {
    expect((await call(PUT, "PUT", { alertConfig: null })).status).toBe(200);
    expect(payload()).toMatchObject({ alertConfig: null });
    expect(txDeleteWhere).toHaveBeenCalledTimes(1);
    expect(txInsertValues).not.toHaveBeenCalled();
  });

  it("PUT with alerts disabled still validates the ids against the project and syncs the rows (B2)", async () => {
    providerRows = [];
    const rejected = await call(PUT, "PUT", { alertConfig: { enabled: false, notificationProviders: [PROVIDER] } });
    expect(rejected.status).toBe(400);
    providerRows = [{ id: PROVIDER }];
    const ok = await call(PUT, "PUT", { alertConfig: { enabled: false, notificationProviders: [PROVIDER] } });
    expect(ok.status).toBe(200);
    expect(txInsertValues).toHaveBeenCalledWith([{ monitorId: ID, notificationProviderId: PROVIDER }]);
  });

  it("PATCH validates and syncs the provider rows with every alertConfig write, enabled or not (B2)", async () => {
    providerRows = [];
    const rejected = await call(PATCH, "PATCH", { alertConfig: { enabled: false, notificationProviders: [PROVIDER] } });
    expect(rejected.status).toBe(400);
    providerRows = [{ id: PROVIDER }];
    const ok = await call(PATCH, "PATCH", { alertConfig: { enabled: false, notificationProviders: [PROVIDER] } });
    expect(ok.status).toBe(200);
    expect(txInsertValues).toHaveBeenCalledWith([{ monitorId: ID, notificationProviderId: PROVIDER }]);
  });

  it("PUT without alertConfig leaves the delivery rows alone (B2)", async () => {
    await call(PUT, "PUT", { name: "x" });
    expect(txDeleteWhere).not.toHaveBeenCalled();
  });

  it("PUT keeps credentials exactly as sent (B3)", async () => {
    const auth = { type: "basic", username: "ab${x}", password: "p<b>w$" };
    expect((await call(PUT, "PUT", { config: { timeoutSeconds: 30, auth } })).status).toBe(200);
    expect((payload().config as { auth: unknown }).auth).toEqual(auth);
  });

  it.each([1.5, 0, 1441, "5", null])("PUT and PATCH reject frequencyMinutes %p (B5)", async (frequencyMinutes) => {
    expect((await call(PUT, "PUT", { frequencyMinutes })).status).toBe(400);
    expect((await call(PATCH, "PATCH", { frequencyMinutes })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects raising the timeout above, or the interval below, the other, on PUT and PATCH (B7)", async () => {
    expect((await call(PUT, "PUT", { frequencyMinutes: 1, config: { timeoutSeconds: 90 } })).status).toBe(400);
    expect((await call(PATCH, "PATCH", { frequencyMinutes: 1 })).status).toBe(200);
    expect((await call(PATCH, "PATCH", { config: { timeoutSeconds: 301 } })).status).toBe(400);
    findFirst.mockResolvedValue({ ...stored, frequencyMinutes: 10, config: { ...stored.config, timeoutSeconds: 590 } });
    expect((await call(PATCH, "PATCH", { frequencyMinutes: 9 })).status).toBe(400);
  });

  it("a legacy monitor whose stored timeout exceeds the interval saves unrelated edits, including a UI-shaped full config (B7)", async () => {
    const legacy = { ...stored, config: { ...stored.config, timeoutSeconds: 600 } };
    findFirst.mockResolvedValue(legacy);
    expect((await call(PUT, "PUT", { name: "renamed", frequencyMinutes: 5, config: legacy.config })).status).toBe(200);
    expect((await call(PATCH, "PATCH", { name: "renamed" })).status).toBe(200);
    expect((await call(PATCH, "PATCH", { config: { method: "GET" } })).status).toBe(200);
    // Narrowing the gap is allowed, widening it is not.
    expect((await call(PUT, "PUT", { config: { ...legacy.config, timeoutSeconds: 400 } })).status).toBe(200);
    expect((await call(PUT, "PUT", { config: { ...legacy.config, timeoutSeconds: 700 } })).status).toBe(400);
  });

});

describe("target limits on update paths", () => {
  it.each([`https://example.com/${"a".repeat(2048)}`, "https://example.com/a\u0000b"])("PUT and PATCH answer 400 for an unstorable target", async (target) => {
    expect((await call(PUT, "PUT", { target })).status).toBe(400);
    expect((await call(PATCH, "PATCH", { target })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });
});

describe("review fixes: drifted rows, audit on schedule failure, alertConfig type", () => {
  const { logAuditEvent } = jest.requireMock("@/lib/audit-logger") as { logAuditEvent: jest.Mock };
  const { reconcileMonitorSchedule } = jest.requireMock("@/lib/monitor-schedule-reconcile") as { reconcileMonitorSchedule: jest.Mock };

  it("PUT and PATCH leave delivery rows alone when alertConfig does not carry notificationProviders", async () => {
    findFirst.mockResolvedValue({
      ...stored,
      alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true, alertOnRecovery: true, failureThreshold: 1, recoveryThreshold: 1 },
    });
    expect((await call(PUT, "PUT", { alertConfig: { failureThreshold: 3 } })).status).toBe(200);
    expect((await call(PATCH, "PATCH", { alertConfig: { failureThreshold: 3 } })).status).toBe(200);
    expect(txDeleteWhere).not.toHaveBeenCalled();
    expect(txInsertValues).not.toHaveBeenCalled();
  });

  it("PATCH with notificationProviders: null clears the rows", async () => {
    findFirst.mockResolvedValue({ ...stored, alertConfig: { enabled: false, notificationProviders: [PROVIDER_ID] } });
    expect((await call(PATCH, "PATCH", { alertConfig: { notificationProviders: null } })).status).toBe(200);
    expect(txDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it("PATCH audits a saved change, then answers 503, when the schedule cannot be updated", async () => {
    reconcileMonitorSchedule.mockRejectedValueOnce(new Error("redis down"));
    const res = await call(PATCH, "PATCH", { frequencyMinutes: 10 });
    expect(res.status).toBe(503);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "monitor_updated" }));
  });

  it.each(["x", 5, true, false, 0, "", []])("PUT rejects alertConfig %j with 400", async (alertConfig) => {
    expect((await call(PUT, "PUT", { alertConfig })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });
});
const PROVIDER_ID = "00000000-0000-4000-8000-0000000000aa";

describe("heartbeat edits (B6, B7)", () => {
  const heartbeat = {
    ...stored, type: "heartbeat", target: "", frequencyMinutes: 60, scheduledJobId: null, config: {}, createdAt: "2026-01-01T00:00:00.000Z",
    alertConfig: { enabled: false, notificationProviders: [], incidentEnabled: true, warnings: { heartbeat_late: true } },
    heartbeatTokenHash: "stored-hash", heartbeatTokenEncrypted: "stored-cipher", heartbeatState: { pingSeq: 3 },
  };
  const forged = { heartbeatTokenHash: "f".repeat(64), heartbeatTokenEncrypted: "forged", heartbeatState: null };

  beforeEach(() => {
    findFirst.mockResolvedValue(heartbeat);
    set.mockReturnValue({ where: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([heartbeat]) }) });
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s cannot set or wipe the token and state columns, and never returns them", async (method, handler) => {
    const res = await call(handler, method, { name: "renamed", ...forged });
    expect(res.status).toBe(200);
    for (const k of Object.keys(forged)) expect(payload()).not.toHaveProperty(k);
    const text = JSON.stringify(await res.json());
    expect(text).not.toMatch(/heartbeatToken|stored-hash|stored-cipher|heartbeatState/);
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s refuses a type change away from heartbeat", async (method, handler) => {
    const res = await call(handler, method, { type: "http_request", target: "https://example.com" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("to or from heartbeat");
    expect(set).not.toHaveBeenCalled();
  });

  it("refuses a type change to heartbeat", async () => {
    findFirst.mockResolvedValue(stored);
    expect((await call(PATCH, "PATCH", { type: "heartbeat", target: "" })).status).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s allows an interval up to 31 days and rejects longer", async (method, handler) => {
    expect((await call(handler, method, { frequencyMinutes: 44640 })).status).toBe(200);
    expect((await call(handler, method, { frequencyMinutes: 44641 })).status).toBe(400);
  });

  it("rejects a target on a heartbeat", async () => {
    expect((await call(PATCH, "PATCH", { target: "https://example.com" })).status).toBe(400);
  });

  it("PATCH keeps stored warning toggles on an unrelated alert edit and drops unknown kinds", async () => {
    await call(PATCH, "PATCH", { alertConfig: { failureThreshold: 1, warnings: { made_up: true } } });
    expect((payload().alertConfig as { warnings: unknown }).warnings).toEqual({ heartbeat_late: true });
  });
});

describe("PUT agent monitor gate", () => {
  const synthetic = { ...stored, type: "synthetic_test", target: "", config: { testId: "00000000-0000-4000-8000-0000000000aa" } };
  beforeEach(() => { findFirst.mockResolvedValue(synthetic); });

  it("answers 503 AGENT_WORKERS_PENDING and writes nothing while workers are pending", async () => {
    (assertAgentMonitorRunnable as jest.Mock).mockRejectedValueOnce(new ExecutionQueueError("agent_workers_pending", "pending"));
    const res = await call(PUT, "PUT", { config: { testId: "00000000-0000-4000-8000-0000000000aa" } });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("AGENT_WORKERS_PENDING");
    expect(set).not.toHaveBeenCalled();
  });

  it("gates a resume (status paused to active)", async () => {
    findFirst.mockResolvedValue({ ...synthetic, enabled: false, status: "paused" });
    await call(PUT, "PUT", { status: "up" });
    expect(assertAgentMonitorRunnable).toHaveBeenCalledWith(expect.objectContaining({ type: "synthetic_test", projectId: "project-1", organizationId: "org-1" }));
  });

  it("does not gate a paused or disabled result", async () => {
    await call(PUT, "PUT", { status: "paused" });
    findFirst.mockResolvedValue({ ...synthetic, enabled: false, status: "paused" });
    await call(PUT, "PUT", { name: "renamed" });
    expect(assertAgentMonitorRunnable).not.toHaveBeenCalled();
  });
});
