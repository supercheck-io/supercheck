/** @jest-environment node */
let rows: unknown[][] = [];
jest.mock("@/utils/db", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "leftJoin", "innerJoin", "where", "orderBy", "limit"]) chain[m] = () => chain;
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve(rows.shift() ?? []).then(res);
  // No insert or update: a write inside the transaction throws.
  chain.execute = async () => [];
  chain.transaction = (run: (tx: unknown) => unknown) => run({ select: chain.select, execute: chain.execute });
  return { db: chain };
});
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkMaintenanceWriteRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/status-page-incident-core", () => ({ createStatusPageIncident: jest.fn(), findStatusPageTargetError: jest.fn(), notifyLimitFailure: jest.fn() }));
jest.mock("@/lib/sre/incident-resources", () => ({ resolveIncidentResources: jest.fn() }));
jest.mock("@/lib/sre/lapsed-org-gate", () => ({ lapsedWriteBlock: async () => null }));

import { resolveIncidentResources } from "@/lib/sre/incident-resources";
import { createStatusPageIncident, notifyLimitFailure } from "@/lib/status-page-incident-core";
import { createMaintenanceWindow, updateMaintenanceWindow } from "./windows";

const actor = { userId: "u", organizationId: "org-1", orgPendingDeletion: false, project: { id: "p", userRole: "project_editor" } } as never;
const id = "018f0000-0000-7000-8000-0000000000d1";
const monitorId = "018f0000-0000-7000-8000-0000000000e1";
const schedule = { recurrence: "once", timezone: "UTC", startsOn: "2099-01-01", localStartTime: "01:00", durationMinutes: 60 };
const scheduled = {
  id, ...schedule, localStartTime: "01:00:00", scope: "project", endsOn: null, weekdays: null, monthDay: null, cancelledAt: null, completedAt: null,
  occurrenceStartsAt: new Date("2099-01-01T01:00:00Z"), occurrenceEndsAt: new Date("2099-01-01T02:00:00Z"), updatedAt: new Date(),
};
const nothingPicked = { ok: false, code: "invalid", error: "Pick at least one service or monitor in this project" };
const unknown = { ok: false, code: "not_found", error: "A selected service or monitor was not found in this project" };

beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
});

describe("maintenance window targets", () => {
  it("create: nothing picked is invalid, an id outside the project is not found", async () => {
    await expect(createMaintenanceWindow(actor, { title: "Deploy", scope: "monitors", ...schedule } as never, "mcp")).resolves.toEqual(nothingPicked);
    expect(resolveIncidentResources).not.toHaveBeenCalled();
    jest.mocked(resolveIncidentResources).mockResolvedValueOnce(null);
    await expect(createMaintenanceWindow(actor, { title: "Deploy", scope: "monitors", targets: { monitorIds: [monitorId] }, ...schedule } as never, "api")).resolves.toEqual(unknown);
  });

  it("update: nothing picked is invalid, an id outside the project is not found", async () => {
    rows = [[scheduled], [], []];
    await expect(updateMaintenanceWindow(actor, id, { scope: "services" }, "mcp")).resolves.toEqual(nothingPicked);
    jest.mocked(resolveIncidentResources).mockResolvedValueOnce(null);
    rows = [[scheduled], [], []];
    await expect(updateMaintenanceWindow(actor, id, { scope: "monitors", targets: { monitorIds: [monitorId] } }, "api")).resolves.toEqual(unknown);
  });
});

it.each([
  ["project", { monitorIds: [monitorId] }, 'set scope to "services" or "monitors"'],
  ["project", { serviceIds: [monitorId] }, 'set scope to "services" or "monitors"'],
  ["monitors", { monitorIds: [monitorId], serviceIds: [id] }, "takes only monitor IDs"],
  ["services", { monitorIds: [monitorId], serviceIds: [id] }, "takes only service IDs"],
])("refuses targets that scope %s would ignore (%j)", async (scope, targets, message) => {
  const refused = { ok: false, code: "invalid", error: expect.stringContaining(message) };
  await expect(createMaintenanceWindow(actor, { title: "Deploy", scope, targets, ...schedule } as never, "mcp")).resolves.toMatchObject(refused);
  rows = [[scheduled], [], []];
  await expect(updateMaintenanceWindow(actor, id, { scope: scope as never, targets }, "api")).resolves.toMatchObject(refused);
  // Without a scope the saved one, here the whole project, applies.
  rows = [[scheduled], [], []];
  await expect(updateMaintenanceWindow(actor, id, { targets }, "mcp")).resolves.toMatchObject({ ok: false, code: "invalid", error: expect.stringContaining("covers every monitor") });
  expect(resolveIncidentResources).not.toHaveBeenCalled();
});

it("refuses a create with a field it does not know and an update that changes nothing", async () => {
  await expect(createMaintenanceWindow(actor, { title: "Deploy", scope: "project", ...schedule, monitorIds: [monitorId] } as never, "api"))
    .resolves.toMatchObject({ ok: false, code: "invalid", error: expect.stringContaining("monitorIds") });
  rows = [[scheduled], [], []];
  await expect(updateMaintenanceWindow(actor, id, { titel: "New" } as never, "api"))
    .resolves.toMatchObject({ ok: false, code: "invalid", error: expect.stringMatching(/^Nothing to update\. Send at least one of: title, description, scope, targets/) });
});

it("create: over the subscriber notification limit, or without the limiter, nothing is written", async () => {
  const limit = { allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90 };
  jest.mocked(notifyLimitFailure).mockResolvedValueOnce({ success: false, message: "Too many subscriber notifications", limit });
  const input = { title: "Deploy", scope: "project", ...schedule, notifySubscribers: true, statusPages: [{ statusPageId: id, componentIds: [monitorId] }] };
  await expect(createMaintenanceWindow(actor, input as never, "api")).resolves.toEqual({ ok: false, code: "rate_limited", error: "Too many subscriber notifications", retryAfterSeconds: 90 });
  expect(notifyLimitFailure).toHaveBeenCalledWith([id]);
  expect(createStatusPageIncident).not.toHaveBeenCalled();

  jest.mocked(notifyLimitFailure).mockResolvedValueOnce({ success: false, message: "Subscribers cannot be notified right now", limit: { ...limit, unavailable: true } });
  await expect(createMaintenanceWindow(actor, input as never, "api")).resolves.toMatchObject({ ok: false, code: "unavailable" });
});

describe("a one-off start in the past", () => {
  const now = new Date("2026-12-24T10:30:20Z");
  const today = { ...schedule, title: "Deploy", scope: "project", startsOn: "2026-12-24", durationMinutes: 120 };
  const refused = { ok: false, code: "invalid", error: "The start must be in the future.", fieldErrors: { startsOn: "The start must be in the future." } };
  beforeEach(() => { jest.useFakeTimers({ now }); });
  afterEach(() => { jest.useRealTimers(); });

  it.each(["10:00", "10:25", "07:00"])("create: refuses %s at 10:30 before any read or write", async (localStartTime) => {
    const input = { ...today, localStartTime, statusPages: [{ statusPageId: id, componentIds: [monitorId] }], notifySubscribers: true };
    await expect(createMaintenanceWindow(actor, input as never, "api")).resolves.toEqual(refused);
    expect(notifyLimitFailure).not.toHaveBeenCalled();
    expect(createStatusPageIncident).not.toHaveBeenCalled();
  });

  it.each(["10:26", "10:30", "10:31"])("create: accepts %s at 10:30, so a window can start now", async (localStartTime) => {
    // The first write of the transaction is reached; the mock has none, so it throws there.
    await expect(createMaintenanceWindow(actor, { ...today, localStartTime } as never, "cli")).rejects.toThrow("insert is not a function");
  });

  it("update: refuses to move a scheduled one-off into the past", async () => {
    rows = [[scheduled], [], []];
    await expect(updateMaintenanceWindow(actor, id, { startsOn: "2026-12-24", localStartTime: "10:00", durationMinutes: 120 }, "mcp")).resolves.toEqual(refused);
  });
});
