/** @jest-environment node */
const mockWhere = jest.fn();
const mockEndExpiredTrials = jest.fn();
const mockReconcile = jest.fn();
const mockSuspendLapsed = jest.fn();
const mockSendTrialReminders = jest.fn();
jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: (...args: unknown[]) => mockWhere(...args) }),
    }),
  },
}));
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: () => ({}) }));
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: () => false }));
jest.mock("@/lib/monitor-aggregation-service", () => ({
  monitorAggregationService: {},
}));
jest.mock("@/lib/execution/trial-lifecycle", () => ({
  endExpiredTrials: (...args: unknown[]) => mockEndExpiredTrials(...args),
  sendTrialReminders: (...args: unknown[]) => mockSendTrialReminders(...args),
  reconcilePaidTrialSuspensions: (...args: unknown[]) => mockReconcile(...args),
  suspendLapsedOrganizations: (...args: unknown[]) => mockSuspendLapsed(...args),
}));
jest.mock("@/lib/billing/plan-caps", () => ({
  enforcePlanResourceCaps: jest.fn(async () => ({ organizations: 0, monitorsPaused: 0, statusPagesArchived: 0 })),
}));
const mockSendSetupNudges = jest.fn();
jest.mock("@/lib/execution/lifecycle-emails", () => ({ sendSetupNudges: () => mockSendSetupNudges() }));
jest.mock("@/lib/execution/trial-reminder-delivery", () => ({
  deliverTrialReminder: jest.fn(),
}));
import { TrialLifecycleStrategy } from "./data-lifecycle-service";

const strategy = () =>
  new TrialLifecycleStrategy({
    entityType: "trial_lifecycle",
    cronSchedule: "*/15 * * * *",
    enabled: true,
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockSendTrialReminders.mockResolvedValue({ welcome: 0, day3Tip: 0, ending: 0, ended: 0 });
  mockSuspendLapsed.mockResolvedValue({ organizations: 0, monitorsPaused: 0, statusPagesArchived: 0 });
  mockReconcile.mockResolvedValue({ organizations: 0, monitorsResumed: 0, statusPagesRestored: 0 });
});

it("ends expired trials and reports what changed", async () => {
  mockEndExpiredTrials.mockResolvedValue({
    organizations: 2,
    monitorsPaused: 7,
    statusPagesArchived: 3,
  });
  await expect(strategy().execute()).resolves.toMatchObject({
    success: true,
    entityType: "trial_lifecycle",
    details: { organizations: 2, monitorsPaused: 7, statusPagesArchived: 3 },
  });
});

it("changes nothing on a dry run and only counts expired trials", async () => {
  mockWhere.mockResolvedValue([{ count: 4 }]);
  await expect(strategy().execute(true)).resolves.toMatchObject({
    success: true,
    details: { dryRun: true, expiredTrials: 4 },
  });
  expect(mockEndExpiredTrials).not.toHaveBeenCalled();
});

it("reports a failed run instead of throwing so the schedule keeps running", async () => {
  mockEndExpiredTrials.mockRejectedValue(new Error("database unavailable"));
  await expect(strategy().execute()).resolves.toMatchObject({
    success: false,
    errors: ["database unavailable"],
  });
});

it("reports pending expired trials as its statistics", async () => {
  mockWhere.mockResolvedValue([{ count: 3 }]);
  await expect(strategy().getStats()).resolves.toEqual({
    totalRecords: 3,
    oldRecords: 3,
  });
  mockWhere.mockResolvedValue([]);
  await expect(strategy().getStats()).resolves.toEqual({
    totalRecords: 0,
    oldRecords: 0,
  });
});

it("sends reminders after ending trials and reports them", async () => {
  mockEndExpiredTrials.mockResolvedValue({
    organizations: 1,
    monitorsPaused: 2,
    statusPagesArchived: 1,
  });
  mockSendTrialReminders.mockResolvedValue({ welcome: 3, day3Tip: 2, ending: 1, ended: 1 });
  const result = await strategy().execute();
  expect(result.success).toBe(true);
  expect(result.details).toMatchObject({
    organizations: 1,
    reminders: { welcome: 3, day3Tip: 2, ending: 1, ended: 1 },
  });
  expect(mockSendTrialReminders).toHaveBeenCalledWith({
    deliver: expect.any(Function),
  });
});

it("still ends trials when reminders fail, and records the problem", async () => {
  mockEndExpiredTrials.mockResolvedValue({
    organizations: 1,
    monitorsPaused: 2,
    statusPagesArchived: 0,
  });
  mockSendTrialReminders.mockRejectedValue(new Error("SMTP unavailable"));
  const result = await strategy().execute();
  expect(result.success).toBe(true);
  expect(result.details).toMatchObject({ organizations: 1 });
  expect(result.errors).toEqual(["Trial reminders failed: SMTP unavailable"]);
});

it("still sends reminders when ending trials fails", async () => {
  mockEndExpiredTrials.mockRejectedValue(new Error("database unavailable"));
  await strategy().execute();
  expect(mockSendTrialReminders).toHaveBeenCalled();
});

it("repairs paid organizations that are still suspended and keeps going if that fails", async () => {
  mockEndExpiredTrials.mockResolvedValue({ organizations: 0, monitorsPaused: 0, statusPagesArchived: 0 });
  mockReconcile.mockResolvedValueOnce({ organizations: 1, monitorsResumed: 2, statusPagesRestored: 1 });
  await expect(strategy().execute(false)).resolves.toMatchObject({
    details: { restored: { organizations: 1, monitorsResumed: 2, statusPagesRestored: 1 } },
  });
  mockReconcile.mockRejectedValueOnce(new Error("db down"));
  const failed = await strategy().execute(false);
  expect(failed.errors).toEqual(["Trial restore reconciliation failed: db down"]);
  expect(mockSendTrialReminders).toHaveBeenCalledTimes(2);
});

it("suspends lapsed subscriptions each run and keeps going when that step fails", async () => {
  mockEndExpiredTrials.mockResolvedValue({ organizations: 0, monitorsPaused: 0, statusPagesArchived: 0 });
  mockSuspendLapsed.mockResolvedValueOnce({ organizations: 1, monitorsPaused: 2, statusPagesArchived: 1 });
  await expect(strategy().execute()).resolves.toMatchObject({
    success: true,
    details: { lapsed: { organizations: 1, monitorsPaused: 2, statusPagesArchived: 1 } },
  });
  mockSuspendLapsed.mockRejectedValueOnce(new Error("lock timeout"));
  const result = await strategy().execute();
  expect(result.errors).toEqual(["Lapsed organization suspension failed: lock timeout"]);
  expect(mockSendTrialReminders).toHaveBeenCalledTimes(2);
});

it("sends setup reminders after the trial reminders, reports them only when on, and survives their failure", async () => {
  mockEndExpiredTrials.mockResolvedValue({ organizations: 0, monitorsPaused: 0, statusPagesArchived: 0 });
  mockSendSetupNudges.mockResolvedValueOnce(null);
  expect((await strategy().execute()).details).not.toHaveProperty("setupNudges");
  mockSendSetupNudges.mockResolvedValueOnce({ setupNudge: { sent: 1 } });
  await expect(strategy().execute()).resolves.toMatchObject({ details: { setupNudges: { setupNudge: { sent: 1 } } } });
  expect(mockSendTrialReminders.mock.invocationCallOrder[0]).toBeLessThan(mockSendSetupNudges.mock.invocationCallOrder[0]);
  mockSendSetupNudges.mockRejectedValueOnce(new Error("db down"));
  const failed = await strategy().execute();
  expect(failed).toMatchObject({ success: true, errors: ["Setup reminders failed: db down"] });
});
