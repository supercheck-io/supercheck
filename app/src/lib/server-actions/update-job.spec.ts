/** @jest-environment node */
// Permission denials ask whether the organization is pending deletion; these specs run without a database.
const mockDuplicateNameError = jest.fn();
jest.mock("@/lib/name-conflict", () => ({ duplicateNameError: (...a: unknown[]) => mockDuplicateNameError(...a) }));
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
import { PgDialect } from "drizzle-orm/pg-core";
import { updateJob } from "./update-job";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { scheduleJob } from "@/lib/job-scheduler";

const mockSelect = jest.fn();
jest.mock("server-only", () => ({}));
const mockSet = jest.fn();
const mockWhere = jest.fn();
const mockUpdatedRows = jest.fn(() => [{ id: "job" }]);
const mockWriter = {
  select: () => ({ from: () => ({ where: async () => [] }) }),
  update: jest.fn(() => ({
    set: jest.fn((v: unknown) => (mockSet(v), {
      where: jest.fn((cond: unknown) => (mockWhere(cond), Object.assign(Promise.resolve(undefined), { returning: async () => mockUpdatedRows() }))),
    })),
  })),
  delete: jest.fn(() => ({ where: jest.fn(async () => undefined) })),
  insert: jest.fn(() => ({ values: jest.fn(async () => undefined) })),
};
const mockTransaction = jest.fn(async (fn: (tx: typeof mockWriter) => unknown) => fn(mockWriter));
jest.mock("@/utils/db", () => ({
  db: {
    select: (...args: unknown[]) => mockSelect(...args),
    update: (...args: unknown[]) => (mockWriter.update as (...a: unknown[]) => unknown)(...args),
    delete: (...args: unknown[]) => (mockWriter.delete as (...a: unknown[]) => unknown)(...args),
    insert: (...args: unknown[]) => (mockWriter.insert as (...a: unknown[]) => unknown)(...args),
    transaction: (fn: never) => mockTransaction(fn),
  },
}));
jest.mock("@/lib/project-context", () => ({ PROJECT_MISMATCH_MESSAGE: "Project changed in another tab", requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/job-scheduler", () => ({ scheduleJob: jest.fn(), deleteScheduledJob: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/notification-providers/ownership", () => ({ validateNotificationProviderOwnership: jest.fn() }));
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
  subscriptionService: {
    blockUntilSubscribed: jest.fn(async () => {}),
    requireValidPolarCustomer: jest.fn(async () => {}),
  },
}));

const context = { userId: "user", organizationId: "org", orgPendingDeletion: false, project: { id: "project", name: "P", userRole: "admin" } };
const input = { jobId: "018f0000-0000-7000-8000-000000000002", name: "Job", description: "", cronSchedule: "*/5 * * * *" };

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(checkPermissionWithContext).mockReturnValue(true);
  jest.mocked(subscriptionService.blockUntilSubscribed).mockReset().mockResolvedValue();
  jest.mocked(subscriptionService.requireValidPolarCustomer).mockReset().mockResolvedValue();
});

it.each(["blockUntilSubscribed", "requireValidPolarCustomer"] as const)(
  "rejects an edit before any database access when %s denies access",
  async (guard) => {
    jest.mocked(subscriptionService[guard]).mockRejectedValue(
      new SubscriptionAccessDeniedError("Subscription required", "subscription_required"),
    );
    expect(await updateJob(input, context)).toEqual({
      success: false,
      message: "Subscription required",
      error: "Subscription required",
    });
    expect(mockSelect).not.toHaveBeenCalled();
  },
);

it("checks authorization before billing", async () => {
  jest.mocked(checkPermissionWithContext).mockReturnValue(false);
  expect(await updateJob(input, context)).toEqual({ success: false, error: "Insufficient permissions to edit jobs", message: "Insufficient permissions to edit jobs" });
  expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
});

it("proceeds to the job lookup once both subscription checks pass", async () => {
  mockSelect.mockImplementation(() => { throw new Error("lookup reached"); });
  const result = await updateJob(input, context);
  expect(subscriptionService.blockUntilSubscribed).toHaveBeenCalledWith("org");
  expect(subscriptionService.requireValidPolarCustomer).toHaveBeenCalledWith("org");
  expect(mockSelect).toHaveBeenCalled();
  expect(result).toEqual(expect.objectContaining({ success: false }));
});

it("refuses the edit before any database access when another tab switched the project", async () => {
  expect(await updateJob(input, context, "other-project")).toEqual({
    success: false,
    message: "Project changed in another tab",
    error: "Project changed in another tab",
  });
  expect(checkPermissionWithContext).not.toHaveBeenCalled();
  expect(mockSelect).not.toHaveBeenCalled();
});

it("goes on to the job lookup when the expected project is the active one", async () => {
  mockSelect.mockImplementation(() => { throw new Error("lookup reached"); });
  await updateJob(input, context, "project");
  expect(mockSelect).toHaveBeenCalled();
});

describe("saving a job", () => {
  const TEST_A = "018f0000-0000-7000-8000-00000000000a";
  const TEST_B = "018f0000-0000-7000-8000-00000000000b";
  const rows = (value: unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const method of ["from", "where", "orderBy", "limit"]) chain[method] = () => chain;
    chain.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(value).then(resolve);
    return chain;
  };
  const arrange = (jobType: string, scoped: Array<{ id: string; type: string }>) => {
    mockSelect
      .mockReturnValueOnce(rows([{ id: input.jobId, jobType, cronSchedule: null, scheduledJobId: null, projectId: "project", organizationId: "org" }]))
      .mockReturnValueOnce(rows([]))
      .mockReturnValueOnce(rows(scoped));
  };

  it("rejects a k6 job with more than one test, since only the first would run", async () => {
    arrange("k6", [{ id: TEST_A, type: "performance" }, { id: TEST_B, type: "performance" }]);
    const result = await updateJob({ ...input, tests: [{ id: TEST_A }, { id: TEST_B }] }, context);
    expect(result).toEqual(expect.objectContaining({ success: false, message: expect.stringContaining("exactly one") }));
  });

  it("still lets a legacy multi-test k6 job be edited when its tests are not changed", async () => {
    mockSelect
      .mockReturnValueOnce(rows([{ id: input.jobId, jobType: "k6", cronSchedule: null, scheduledJobId: null, projectId: "project", organizationId: "org" }]))
      .mockReturnValueOnce(rows([{ id: TEST_A }, { id: TEST_B }]))
      .mockReturnValueOnce(rows([{ id: TEST_A, type: "performance" }, { id: TEST_B, type: "performance" }]));
    const result = await updateJob(input, context);
    expect(result).toEqual(expect.objectContaining({ success: true }));
  });

  it("writes the job and its tests in one transaction", async () => {
    arrange("playwright", [{ id: TEST_A, type: "browser" }]);
    const result = await updateJob({ ...input, tests: [{ id: TEST_A }] }, context);
    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  it("changes nothing when one of the chosen tests is not in this project", async () => {
    arrange("playwright", [{ id: TEST_A, type: "browser" }]);
    const result = await updateJob({ ...input, tests: [{ id: TEST_A }, { id: TEST_B }] }, context);
    expect(result).toEqual(expect.objectContaining({ success: false }));
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
    expect(scheduleJob).not.toHaveBeenCalled();
  });

  it("reports a warning, and no next run, when the schedule could not be registered", async () => {
    arrange("playwright", [{ id: TEST_A, type: "browser" }]);
    jest.mocked(scheduleJob).mockRejectedValueOnce(new Error("redis down"));
    const result = await updateJob({ ...input, tests: [{ id: TEST_A }] }, context);
    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect((result as { job: { warning?: string; nextRunAt: string | null } }).job.warning).toEqual(expect.any(String));
    expect((result as { job: { nextRunAt: string | null } }).job.nextRunAt).toBeNull();
    // Clearing the ID lets the next save of the same cron retry the registration.
    expect(mockSet).toHaveBeenCalledWith({ nextRunAt: null, scheduledJobId: null });
  });

  it("retries registration on a save that keeps the cron when no scheduler ID is stored", async () => {
    mockSelect
      .mockReturnValueOnce(rows([{ id: input.jobId, jobType: "playwright", cronSchedule: input.cronSchedule, scheduledJobId: null, projectId: "project", organizationId: "org" }]))
      .mockReturnValueOnce(rows([]))
      .mockReturnValueOnce(rows([{ id: TEST_A, type: "browser" }]));
    jest.mocked(scheduleJob).mockResolvedValueOnce(input.jobId);
    const result = await updateJob({ ...input, tests: [{ id: TEST_A }] }, context);
    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(scheduleJob).toHaveBeenCalledWith(expect.objectContaining({ jobId: input.jobId, cron: input.cronSchedule }));
  });

  it("keeps a registered schedule untouched on a save that keeps the cron", async () => {
    mockSelect
      .mockReturnValueOnce(rows([{ id: input.jobId, jobType: "playwright", cronSchedule: input.cronSchedule, scheduledJobId: input.jobId, projectId: "project", organizationId: "org" }]))
      .mockReturnValueOnce(rows([]))
      .mockReturnValueOnce(rows([{ id: TEST_A, type: "browser" }]));
    const result = await updateJob({ ...input, tests: [{ id: TEST_A }] }, context);
    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(scheduleJob).not.toHaveBeenCalled();
  });
});

it.each([
  ["a sub-minute cron", { cronSchedule: "* * * * * *" }],
  ["a fractional threshold", { alertConfig: { enabled: false, notificationProviders: [], alertOnFailure: true, failureThreshold: 2.5, recoveryThreshold: 1 } }],
])("rejects %s before any database access (c10, c16)", async (_name, extra) => {
  const result = await updateJob({ ...input, ...extra }, context);
  expect(result).toEqual(expect.objectContaining({ success: false }));
  expect(mockSelect).not.toHaveBeenCalled();
});

it("does not re-validate a legacy stored cron or threshold that the caller only inherited", async () => {
  mockSelect.mockImplementation(() => { throw new Error("lookup reached"); });
  const legacy = {
    ...input,
    cronSchedule: "* * * * * *",
    alertConfig: { enabled: false, notificationProviders: [], alertOnFailure: true, failureThreshold: 500, recoveryThreshold: 1 },
  };
  await updateJob(legacy, { ...context, inherited: { cronSchedule: true, alertConfig: true } });
  expect(mockSelect).toHaveBeenCalled();
});

it("only caps a description the caller supplied, not an inherited legacy one", async () => {
  mockSelect.mockImplementation(() => { throw new Error("lookup reached"); });
  const legacy = { ...input, description: "x".repeat(5000) };
  await updateJob(legacy, { ...context, inherited: { description: true } });
  expect(mockSelect).toHaveBeenCalled();
  mockSelect.mockClear();
  expect(await updateJob(legacy, context)).toMatchObject({ success: false, message: expect.stringContaining("2000") });
  expect(mockSelect).not.toHaveBeenCalled();
});

it("accepts an inherited null threshold instead of failing an unrelated edit", async () => {
  mockSelect.mockImplementation(() => { throw new Error("lookup reached"); });
  const alertConfig = { enabled: false, notificationProviders: [], alertOnFailure: true, failureThreshold: null, recoveryThreshold: null };
  await updateJob({ ...input, alertConfig } as never, { ...context, inherited: { alertConfig: true } });
  expect(mockSelect).toHaveBeenCalled();
});

function mockJob(stored: unknown) {
  const testId = "018f0000-0000-7000-8000-0000000000a1";
  mockSelect
    .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ id: input.jobId, jobType: "playwright", alertConfig: stored }] }) }) })
    .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [{ id: testId }] }) }) })
    .mockReturnValueOnce({ from: () => ({ where: async () => [{ id: testId, type: "browser" }] }) });
}

it("accepts an empty channel list when timeouts open incidents", async () => {
  mockJob({ enabled: true, alertOnFailure: false, alertOnTimeout: true });
  const result = await updateJob({ ...input, alertConfig: { notificationProviders: [] } }, context);
  expect(result).toMatchObject({ success: true });
  expect(mockSet.mock.calls[0][0].alertConfig).toMatchObject({ notificationProviders: [], alertOnTimeout: true });
});

it("rejects clearing the last channel when incidents are off", async () => {
  mockSelect.mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ id: input.jobId, alertConfig: { enabled: true, incidentEnabled: false } }] }) }) });
  const result = await updateJob({ ...input, alertConfig: { notificationProviders: [] } }, context);
  expect(result).toMatchObject({ success: false, error: expect.stringContaining("notification channel") });
});

it("update without alertOnFailure keeps a stored false", async () => {
  mockJob({ enabled: false, notificationProviders: [], alertOnFailure: false, alertOnSuccess: true, failureThreshold: 3, recoveryThreshold: 2 });
  const result = await updateJob({ ...input, alertConfig: { customMessage: "hi" } } as never, context);
  expect(result).toMatchObject({ success: true });
  expect(mockSet.mock.calls[0][0].alertConfig).toMatchObject({ alertOnFailure: false, failureThreshold: 3, recoveryThreshold: 2, customMessage: "hi" });
});

it("clears a stored incident severity with null (Auto) and keeps it when omitted", async () => {
  const stored = { enabled: false, notificationProviders: [], alertOnFailure: true, incidentSeverity: "sev1" };
  mockJob(stored);
  await updateJob({ ...input, alertConfig: { incidentSeverity: null } } as never, context);
  expect(mockSet.mock.calls[0][0].alertConfig.incidentSeverity).toBeUndefined();
  mockSet.mockClear();
  mockJob(stored);
  await updateJob({ ...input, alertConfig: { customMessage: "hi" } } as never, context);
  expect(mockSet.mock.calls[0][0].alertConfig.incidentSeverity).toBe("sev1");
});

it("keeps the runbook link when omitted, clears it with null and refuses anything but https", async () => {
  const stored = { enabled: false, notificationProviders: [], alertOnFailure: true, runbookUrl: "https://wiki.example.com/fix" };
  mockJob(stored);
  await updateJob({ ...input, alertConfig: { customMessage: "hi" } } as never, context);
  expect(mockSet.mock.calls[0][0].alertConfig.runbookUrl).toBe(stored.runbookUrl);
  mockSet.mockClear();
  mockJob(stored);
  await updateJob({ ...input, alertConfig: { runbookUrl: null } } as never, context);
  expect(mockSet.mock.calls[0][0].alertConfig.runbookUrl).toBeUndefined();
  mockSet.mockClear();
  expect(await updateJob({ ...input, alertConfig: { runbookUrl: "http://wiki.example.com" } } as never, context)).toMatchObject({ success: false, message: expect.stringContaining("Runbook link must be") });
  expect(mockSet).not.toHaveBeenCalled();
});

it("applies create defaults when no alertConfig is stored", async () => {
  mockJob(null);
  await updateJob({ ...input, alertConfig: { alertOnSuccess: true } } as never, context);
  expect(mockSet.mock.calls[0][0].alertConfig).toMatchObject({ enabled: false, alertOnFailure: true, failureThreshold: 1, recoveryThreshold: 1, alertOnSuccess: true });
});

describe("input limits and concurrent edits", () => {
  it.each([
    ["a blank name", { name: "   " }, "Title is required"],
    ["a name over 255 characters", { name: "x".repeat(256) }, "255"],
    ["a description over 2000 characters", { description: "x".repeat(2001) }, "2000"],
  ])("rejects %s with a readable message and no database access", async (_label, extra, text) => {
    const result = (await updateJob({ ...input, ...extra }, context)) as { success: boolean; message: string; error: unknown };
    expect(result.success).toBe(false);
    expect(result.message).toContain(text);
    expect(typeof result.error).toBe("string");
    expect(mockSelect).not.toHaveBeenCalled();
  });

  describe("more than 50 tests", () => {
    const ids = Array.from({ length: 51 }, (_, i) => `018f0000-0000-7000-8000-${String(i).padStart(12, "0")}`);
    const chain = (value: unknown[]) => {
      const c: Record<string, unknown> = {};
      for (const m of ["from", "where", "orderBy", "limit"]) c[m] = () => c;
      c.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(value).then(resolve);
      return c;
    };
    const arrange = (current: string[]) => mockSelect.mockReset()
      .mockReturnValueOnce(chain([{ id: input.jobId, jobType: "playwright", cronSchedule: null, scheduledJobId: null, projectId: "project", organizationId: "org" }]))
      .mockReturnValueOnce(chain(current.map((id) => ({ id }))))
      .mockReturnValueOnce(chain(ids.map((id) => ({ id, type: "browser" }))));

    it("rejects a changed selection over the cap", async () => {
      arrange([]);
      expect(await updateJob({ ...input, tests: ids.map((id) => ({ id })) }, context)).toMatchObject({ success: false, message: expect.stringContaining("at most 50") });
    });

    it("lets an unchanged legacy selection over the cap through", async () => {
      arrange(ids);
      const result = (await updateJob({ ...input, tests: ids.map((id) => ({ id })) }, context)) as { message?: string };
      expect(result.message ?? "").not.toContain("at most 50");
    });
  });

  it("refuses a rename to a name another job uses, and passes the job so its own name stays allowed", async () => {
    // Only the job lookup runs before the name check.
    mockSelect.mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ id: input.jobId, name: "Old", jobType: "playwright", alertConfig: null }] }) }) });
    mockDuplicateNameError.mockResolvedValueOnce('A job named "x" already exists in this project. Choose a different name.');
    const result = await updateJob(input, context);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("already exists") });
    expect(mockDuplicateNameError).toHaveBeenCalledWith("job", expect.any(String), input.name, { id: input.jobId, name: "Old" });
    expect(mockUpdatedRows).not.toHaveBeenCalled();
  });

  it("answers name_taken when a concurrent rename wins the unique index inside the transaction", async () => {
    mockJob(null);
    const violation = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "jobs_project_lower_name_idx" });
    mockTransaction.mockRejectedValueOnce(Object.assign(new Error("Failed query"), { cause: violation }));
    const message = 'A job named "Job" already exists in this project. Choose a different name.';
    expect(await updateJob(input, context)).toEqual({ success: false, message, error: message, code: "name_taken" });
  });

  it("reports a conflict when the job changed since the editor loaded it", async () => {
    mockJob(null);
    mockUpdatedRows.mockReturnValueOnce([]);
    const result = await updateJob({ ...input, expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }, context);
    expect(result).toMatchObject({ success: false, message: expect.stringContaining("changed since you opened it") });
  });

  it("only adds the updatedAt condition when the caller supplies expectedUpdatedAt", async () => {
    mockJob(null);
    await updateJob(input, context);
    const chunks = () => (mockWhere.mock.calls[0][0] as { queryChunks: unknown[] }).queryChunks.length;
    const without = chunks();
    mockWhere.mockClear();
    mockJob(null);
    await updateJob({ ...input, expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }, context);
    expect(chunks()).toBeGreaterThan(without);
  });

  it("rejects a stale update of a job that had never been updated", async () => {
    mockJob(null);
    mockWhere.mockClear();
    mockUpdatedRows.mockReturnValueOnce([]);
    const result = await updateJob({ ...input, expectedUpdatedAt: null }, context);
    expect(result).toMatchObject({ success: false, message: expect.stringContaining("changed since you opened it") });
    const { sql, params } = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]);
    expect(sql).toContain('"updated_at" is null');
    expect(params).toHaveLength(1);
  });
});

it("accepts a canonical UUID that is not RFC 4122 (any version or variant) as a job or test id", async () => {
  // Version-strict validation answered a bare "Invalid UUID" here, while the create path looks the id up.
  const canonical = "11111111-1111-1111-1111-111111111111";
  mockSelect.mockImplementation(() => { throw new Error("lookup reached"); });
  await updateJob({ ...input, jobId: canonical, tests: [{ id: canonical }] }, context);
  expect(mockSelect).toHaveBeenCalled();
});
