/** @jest-environment node */
// Loaded before the mocked free-plan so its circular import of trial-limits resolves.
import "@/lib/execution/trial-limits";
import {
  clearExecutionPolicyCache,
  POLICY_TTL_MS,
  getExecutionPolicy,
  assertExecutionWorkload,
  type ExecutionPolicy,
} from "./execution-policy";
import { db } from "@/utils/db";
import { isCloudHosted, isPolarEnabled } from "@/lib/feature-flags";
import {
  subscriptionService,
  SubscriptionAccessDeniedError,
} from "@/lib/services/subscription-service";

jest.mock("@/utils/db", () => ({
  db: { query: { executionEntitlements: { findFirst: jest.fn() } }, select: jest.fn() },
}));
jest.mock("@/lib/feature-flags", () => ({
  isCloudHosted: jest.fn(),
  isPolarEnabled: jest.fn(),
}));
const isOnFreePlan = jest.fn();
jest.mock("@/lib/billing/free-plan", () => ({
  ...jest.requireActual("@/lib/billing/free-plan"),
  isOnFreePlan: (...args: unknown[]) => isOnFreePlan(...args),
}));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {}
  return {
    SubscriptionAccessDeniedError,
    subscriptionService: {
      blockUntilSubscribed: jest.fn(),
      requireValidPolarCustomer: jest.fn(),
      getOrganizationPlan: jest.fn(),
    },
  };
});
const trial = {
  organizationId: "org",
  expiresAt: new Date(Date.now() + 60_000),
  runningCapacity: 1,
  queuedCapacity: 5,
  k6MaxVus: 5,
  playwrightBudgetMs: 1800000,
  playwrightUsedMs: 0,
  k6BudgetVuMs: 9_000_000,
  k6UsedVuMs: 0,
  trialStartedAt: new Date(0),
  maxMonitors: 5,
  minCheckIntervalMinutes: 5,
  maxStatusPages: 2,
  maxStatusPageSubscribers: 50,
  maxTeamMembers: 3,
  maxProjects: 3,
  sreInvestigationUnits: 5,
  aiCredits: 100,
  lifecycleEndedAt: null,
  midwayNotifiedAt: null,
  browserHalfNotifiedAt: null,
  browserFullNotifiedAt: null,
  endingNotifiedAt: null,
  endedNotifiedAt: null,
  welcomeNotifiedAt: null,
  day3TipNotifiedAt: null,
};
beforeEach(() => {
  jest.clearAllMocks();
  clearExecutionPolicyCache();
  jest.mocked(isCloudHosted).mockReturnValue(true);
  jest.mocked(isPolarEnabled).mockReturnValue(true);
  isOnFreePlan.mockResolvedValue(false);
  jest.mocked(subscriptionService.blockUntilSubscribed).mockResolvedValue();
  jest
    .mocked(subscriptionService.requireValidPolarCustomer)
    .mockResolvedValue();
  jest
    .mocked(subscriptionService.getOrganizationPlan)
    .mockResolvedValue({ runningCapacity: 3, queuedCapacity: 30 } as Awaited<
      ReturnType<typeof subscriptionService.getOrganizationPlan>
    >);
  jest
    .mocked(db.query.executionEntitlements.findFirst)
    .mockResolvedValue(undefined);
});
it("keeps entitled organizations ahead of trials using current plan limits", async () => {
  await expect(getExecutionPolicy("org")).resolves.toMatchObject({
    tier: "paid",
    priority: 0,
    runningCapacity: 3,
    queuedCapacity: 30,
  });
  expect(subscriptionService.requireValidPolarCustomer).toHaveBeenCalledWith(
    "org",
    { allowTrial: false },
  );
});
it("allows a separately recorded unexpired trial after access denial", async () => {
  jest
    .mocked(subscriptionService.blockUntilSubscribed)
    .mockRejectedValue(
      new SubscriptionAccessDeniedError("inactive", "subscription_required"),
    );
  jest
    .mocked(db.query.executionEntitlements.findFirst)
    .mockResolvedValue(trial);
  await expect(getExecutionPolicy("org")).resolves.toMatchObject({
    tier: "trial",
    priority: 1,
    runningCapacity: 1,
    queuedCapacity: 5,
  });
});
it("refuses missing or expired cloud entitlements instead of defaulting to capacity", async () => {
  jest.mocked(isPolarEnabled).mockReturnValue(false);
  await expect(getExecutionPolicy("org")).rejects.toThrow(
    "Execution entitlement required",
  );
  jest
    .mocked(db.query.executionEntitlements.findFirst)
    .mockResolvedValue({ ...trial, expiresAt: new Date(0) });
  await expect(getExecutionPolicy("org")).rejects.toThrow(
    "Execution entitlement required",
  );
});
it("explains the Free plan when an expired trial belongs to an organization with no paid access", async () => {
  isOnFreePlan.mockResolvedValue(true);
  jest
    .mocked(subscriptionService.blockUntilSubscribed)
    .mockRejectedValue(
      new SubscriptionAccessDeniedError("inactive", "subscription_required"),
    );
  jest
    .mocked(db.query.executionEntitlements.findFirst)
    .mockResolvedValue({ ...trial, expiresAt: new Date(Date.now() - 1) } as never);
  await expect(getExecutionPolicy("org")).rejects.toMatchObject({
    status: 402,
    message: "Running tests and jobs is not included in the Free plan. Upgrade to Plus to run them.",
  });
});
it("does not turn operational failures into trial access", async () => {
  jest
    .mocked(subscriptionService.blockUntilSubscribed)
    .mockRejectedValue(new Error("database unavailable"));
  jest
    .mocked(db.query.executionEntitlements.findFirst)
    .mockResolvedValue(trial);
  await expect(getExecutionPolicy("org")).rejects.toThrow(
    "database unavailable",
  );
});
it("preserves self hosted capacity overrides", async () => {
  jest.mocked(isCloudHosted).mockReturnValue(false);
  const previous = process.env.RUNNING_CAPACITY;
  process.env.RUNNING_CAPACITY = "7";
  try {
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({
      tier: "paid",
      runningCapacity: 7,
    });
  } finally {
    if (previous === undefined)
      Reflect.deleteProperty(process.env, "RUNNING_CAPACITY");
    else process.env.RUNNING_CAPACITY = previous;
  }
});

describe("local execution capacity", () => {
  const originalRunning = process.env.RUNNING_CAPACITY;
  const originalQueued = process.env.QUEUED_CAPACITY;
  beforeEach(() => {
    Reflect.deleteProperty(process.env, "RUNNING_CAPACITY");
    Reflect.deleteProperty(process.env, "QUEUED_CAPACITY");
    jest.mocked(isCloudHosted).mockReturnValue(false);
  });
  afterEach(() => {
    if (originalRunning === undefined) Reflect.deleteProperty(process.env, "RUNNING_CAPACITY");
    else process.env.RUNNING_CAPACITY = originalRunning;
    if (originalQueued === undefined) Reflect.deleteProperty(process.env, "QUEUED_CAPACITY");
    else process.env.QUEUED_CAPACITY = originalQueued;
  });
  it("defaults to one worker (1 running, 10 queued) without reading the unlimited plan", async () => {
    jest.mocked(subscriptionService.getOrganizationPlan).mockResolvedValueOnce({ runningCapacity: 999, queuedCapacity: 9999 } as never);
    await expect(getExecutionPolicy("org")).resolves.toEqual({
      tier: "paid", priority: 0, runningCapacity: 1, queuedCapacity: 10,
    });
    expect(subscriptionService.getOrganizationPlan).not.toHaveBeenCalled();
  });
  it("uses both environment overrides", async () => {
    process.env.RUNNING_CAPACITY = "4";
    process.env.QUEUED_CAPACITY = "40";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 4, queuedCapacity: 40 });
  });
  it("uses the default for the other capacity when only one override exists", async () => {
    process.env.QUEUED_CAPACITY = "80";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 1, queuedCapacity: 80 });
  });
  it("falls back to the default when an override is not a number", async () => {
    process.env.RUNNING_CAPACITY = "many";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 1, queuedCapacity: 10 });
    clearExecutionPolicyCache();
    process.env.RUNNING_CAPACITY = "4workers";
    process.env.QUEUED_CAPACITY = "-0.5";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 1, queuedCapacity: 10 });
    clearExecutionPolicyCache();
    process.env.RUNNING_CAPACITY = "1e1";
    process.env.QUEUED_CAPACITY = "-1e-324";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 1, queuedCapacity: 10 });
  });
  it("falls back to the default for a running capacity below 1 and keeps a queue of 0", async () => {
    process.env.RUNNING_CAPACITY = "0";
    process.env.QUEUED_CAPACITY = "0";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 1, queuedCapacity: 0 });
    clearExecutionPolicyCache();
    process.env.RUNNING_CAPACITY = "-3";
    process.env.QUEUED_CAPACITY = "-1";
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ runningCapacity: 1, queuedCapacity: 10 });
  });
});

describe("trial workload admission", () => {
  const policy: ExecutionPolicy = {
    tier: "trial",
    priority: 1,
    runningCapacity: 1,
    queuedCapacity: 5,
    expiresAt: new Date(Date.now() + 60_000),
    k6MaxVus: 2,
    k6RemainingVuMs: 9_000_000, playwrightRemainingMs: 1000,
  };
  // Fresh entitlement row plus the allowance held by in-flight reservations, as the worker sees them.
  const mockFresh = (used: { playwrightUsedMs?: number; k6UsedVuMs?: number }, held: { pw?: number; k6?: number } = {}) => {
    jest.mocked(db.query.executionEntitlements.findFirst).mockResolvedValue({ ...trial, ...used } as never);
    jest.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => Promise.resolve([{ playwrightHeldMs: held.pw ?? 0, k6HeldVuMs: held.k6 ?? 0 }]) }),
    } as never);
  };
  beforeEach(() => mockFresh({}));
  it("admits arbitrary trial k6 scripts while VU-minutes remain", async () => {
    mockFresh({ k6UsedVuMs: trial.k6BudgetVuMs - 10_000 });
    await expect(assertExecutionWorkload("org", policy, "k6")).resolves.toBeUndefined();
  });
  it("refuses a load test when the trial ends in under five seconds", async () => {
    jest.mocked(db.query.executionEntitlements.findFirst).mockResolvedValue({ ...trial, expiresAt: new Date(Date.now() + 4_000) } as never);
    await expect(assertExecutionWorkload("org", policy, "k6")).rejects.toMatchObject({ status: 402, inFlightOnly: false });
  });
  it("refuses an exhausted browser quota", async () => {
    mockFresh({ playwrightUsedMs: trial.playwrightBudgetMs });
    await expect(assertExecutionWorkload("org", policy, "playwright")).rejects.toMatchObject({ status: 402 });
  });
  it("refuses a load test once less than a minimum run at the VU cap remains", async () => {
    // policy.k6MaxVus is 2, so the minimum run is 10 000 VU-ms.
    mockFresh({ k6UsedVuMs: trial.k6BudgetVuMs - 10_000 });
    await expect(assertExecutionWorkload("org", policy, "k6")).resolves.toBeUndefined();
    mockFresh({ k6UsedVuMs: trial.k6BudgetVuMs - 9_999 });
    await expect(assertExecutionWorkload("org", policy, "k6"))
      .rejects.toMatchObject({ status: 402, message: "Trial load-testing allowance exhausted" });
  });
  it("marks a shortfall caused only by in-flight reservations, not a genuine one", async () => {
    mockFresh({}, { pw: trial.playwrightBudgetMs });
    await expect(assertExecutionWorkload("org", policy, "playwright")).rejects.toMatchObject({ status: 402, inFlightOnly: true });
    mockFresh({ playwrightUsedMs: trial.playwrightBudgetMs }, { pw: 1000 });
    await expect(assertExecutionWorkload("org", policy, "playwright")).rejects.toMatchObject({ status: 402, inFlightOnly: false });
    mockFresh({}, { k6: trial.k6BudgetVuMs });
    await expect(assertExecutionWorkload("org", policy, "k6")).rejects.toMatchObject({ inFlightOnly: true });
    mockFresh({ k6UsedVuMs: trial.k6BudgetVuMs }, { k6: 0 });
    await expect(assertExecutionWorkload("org", policy, "k6")).rejects.toMatchObject({ inFlightOnly: false });
  });
  it("treats an expired entitlement as having no remaining trial allowance", async () => {
    jest.mocked(db.query.executionEntitlements.findFirst).mockResolvedValue({ ...trial, expiresAt: new Date(Date.now() - 1) } as never);
    await expect(assertExecutionWorkload("org", policy, "playwright")).rejects.toMatchObject({ status: 402 });
    await expect(assertExecutionWorkload("org", policy, "k6")).rejects.toMatchObject({ status: 402 });
  });
  it("subtracts in-flight reservations from a fresh read, ignoring the cached policy", async () => {
    // The cached policy still shows the whole allowance; the worker would refuse this run.
    const stale = { ...policy, k6RemainingVuMs: 9_000_000, playwrightRemainingMs: 1_800_000 };
    mockFresh({}, { k6: trial.k6BudgetVuMs });
    await expect(assertExecutionWorkload("org", stale, "k6")).rejects.toMatchObject({ status: 402 });
    mockFresh({}, { pw: trial.playwrightBudgetMs });
    await expect(assertExecutionWorkload("org", stale, "playwright")).rejects.toMatchObject({ status: 402 });
  });
  it("shares one policy resolution between the calls of a request but never caches a failure", async () => {
    jest.mocked(isPolarEnabled).mockReturnValue(false);
    jest.mocked(db.query.executionEntitlements.findFirst).mockResolvedValue(trial as never);
    await getExecutionPolicy("org");
    await getExecutionPolicy("org");
    expect(db.query.executionEntitlements.findFirst).toHaveBeenCalledTimes(1);

    clearExecutionPolicyCache();
    jest.mocked(db.query.executionEntitlements.findFirst).mockResolvedValueOnce(undefined as never);
    await expect(getExecutionPolicy("org")).rejects.toMatchObject({ status: 402 });
    await expect(getExecutionPolicy("org")).resolves.toMatchObject({ tier: "trial" });
  });
  it("keeps a resolution across consecutive 5-second queue passes, so promotion does not re-resolve every tick", async () => {
    jest.mocked(isPolarEnabled).mockReturnValue(false);
    const start = Date.now();
    // Pin the clock and trial expiry to one instant so a slow worker cannot shift the cache window.
    jest.mocked(db.query.executionEntitlements.findFirst).mockResolvedValue({ ...trial, expiresAt: new Date(start + 120_000) } as never);
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(start);
    try {
      await getExecutionPolicy("org");
      for (const pass of [5_000, 10_000, 15_000, 25_000]) {
        now.mockReturnValue(start + pass);
        await getExecutionPolicy("org");
      }
      expect(db.query.executionEntitlements.findFirst).toHaveBeenCalledTimes(1);

      // ...but a change is picked up once the window has passed.
      now.mockReturnValue(start + POLICY_TTL_MS + 1);
      await getExecutionPolicy("org");
      expect(db.query.executionEntitlements.findFirst).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });
  describe("trial browser and API tests", () => {
    it("admits trial scripts targeting unregistered public URLs", async () => {
      await expect(assertExecutionWorkload("org", policy, "playwright")).resolves.toBeUndefined();
    });
    it("does not restrict paid workloads", async () => {
      await expect(assertExecutionWorkload("org", { tier: "paid", priority: 0, runningCapacity: 5, queuedCapacity: 50 },
        "playwright")).resolves.toBeUndefined();
    });
  });
});
