/** @jest-environment node */

import { NextRequest } from "next/server";
import { jobs, jobTests, tests } from "@/db/schema";

const mockSet = jest.fn();
const tables: Record<string, unknown[]> = {};
// The answer of each test lookup in turn; when empty, every lookup returns tables.tests.
let testLookups: unknown[][] = [];
const rowsFor = (t: unknown) =>
  t === jobs ? tables.jobs : t === jobTests ? tables.jobTests : t === tests ? (testLookups.shift() ?? tables.tests) : [];

jest.mock("@/utils/db", () => {
  // Chainable query: awaitable at any point, resolves to the rows of the table passed to from().
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {
      where: () => c,
      orderBy: () => c,
      limit: () => c,
      then: (res: (v: unknown[]) => unknown) => Promise.resolve(rows).then(res),
    };
    return c;
  };
  return {
    db: {
      select: jest.fn(() => ({ from: (t: unknown) => chain(rowsFor(t)) })),
      insert: jest.fn(() => ({ values: jest.fn().mockResolvedValue(undefined) })),
      update: jest.fn(() => ({ set: (v: unknown) => (mockSet(v), { where: jest.fn().mockResolvedValue(undefined) }) })),
    },
  };
});
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn().mockResolvedValue({
    userId: "u1", organizationId: "org-1", project: { id: "p1", name: "P" }, isCliAuth: true,
  }),
  isAuthError: jest.fn().mockReturnValue(false),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn().mockReturnValue(true) }));
jest.mock("@/lib/queue", () => ({ addJobToQueue: jest.fn().mockResolvedValue({ status: "queued" }), addK6JobToQueue: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/k6-validator", () => ({ validateK6Script: jest.fn() }));
jest.mock("@/lib/job-execution-utils", () => ({
  decodeTestScript: jest.fn(async (s: string) => s),
  applyVariablesToTestScripts: jest.fn(async (scripts: unknown[]) => ({
    processedTestScripts: scripts,
    variableResolution: { variables: {}, secrets: {}, files: {} },
  })),
}));
jest.mock("@/lib/execution/execution-policy", () => ({
  ExecutionWorkloadError: class extends Error {},
  getExecutionPolicy: jest.fn().mockResolvedValue({ tier: "free" }),
}));
jest.mock("@/lib/services/polar-usage.service", () => ({ polarUsageService: { shouldBlockUsage: jest.fn() } }));
jest.mock("@/lib/location-registry", () => ({
  assertProjectSupportsBrowser: jest.fn().mockResolvedValue(undefined),
  resolveProjectK6Location: jest.fn(),
  LocationWorkloadUnavailableError: class extends Error {},
}));
jest.mock("@/lib/job-status-sync", () => ({ syncJobStatusFromRuns: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/execution-rate-limiter", () => ({ checkExecutionRateLimit: jest.fn().mockResolvedValue({ allowed: true }) }));

import { POST } from "./route";
import { addJobToQueue } from "@/lib/queue";
import { syncJobStatusFromRuns } from "@/lib/job-status-sync";
import { getExecutionPolicy } from "@/lib/execution/execution-policy";
import { polarUsageService } from "@/lib/services/polar-usage.service";
import { db } from "@/utils/db";

const JOB_ID = "11111111-1111-4111-8111-111111111111";

describe("POST /api/jobs/run", () => {
  it("answers 404, not 500, for a malformed job id", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/jobs/run", {
        method: "POST",
        body: JSON.stringify({ jobId: "nope", trigger: "remote", tests: [{ id: "t" }] }),
      }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Job not found" });
  });

  it.each([
    ["belongs to another project", [{ organizationId: "org-1", projectId: "p2", jobType: "playwright", name: "J" }]],
    ["does not exist", []],
  ])("answers 404 and starts nothing when the job %s", async (_name, found) => {
    jest.clearAllMocks();
    tables.jobs = found;
    tables.jobTests = [{ id: "saved-test" }];
    tables.tests = [{ id: "saved-test", title: "Saved", script: "saved-script", type: "browser" }];
    const res = await POST(
      new NextRequest("http://localhost/api/jobs/run", {
        method: "POST",
        body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "saved-test" }] }),
      }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Job not found" });
    expect(db.insert).not.toHaveBeenCalled();
    expect(addJobToQueue).not.toHaveBeenCalled();
  });

  it("answers 402 and stores no run once a paid organization reached its spending limit", async () => {
    jest.clearAllMocks();
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "playwright", name: "J" }];
    tables.jobTests = [{ id: "saved-test" }];
    tables.tests = [{ id: "saved-test", title: "Saved", script: "saved-script", type: "browser" }];
    jest.mocked(getExecutionPolicy).mockResolvedValueOnce({ tier: "paid" } as never);
    jest.mocked(polarUsageService.shouldBlockUsage).mockResolvedValueOnce({ blocked: true, reason: "Monthly spending limit of $70.00 reached." });
    const res = await POST(
      new NextRequest("http://localhost/api/jobs/run", { method: "POST", body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "saved-test" }] }) }),
    );
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "BILLING_BLOCKED", blocked: true });
    expect(polarUsageService.shouldBlockUsage).toHaveBeenCalledWith("org-1");
    expect(db.insert).not.toHaveBeenCalled();
    expect(addJobToQueue).not.toHaveBeenCalled();
  });

  it("runs the job's saved tests, not the caller-supplied ids", async () => {
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "playwright", name: "J" }];
    tables.jobTests = [{ id: "saved-test" }];
    // The tests lookup returns one row regardless of the id asked for; the id sent must be the saved one.
    tables.tests = [{ id: "saved-test", title: "Saved", script: "saved-script", type: "browser" }];

    const res = await POST(
      new NextRequest("http://localhost/api/jobs/run", {
        method: "POST",
        body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "attacker-test" }, { id: "attacker-test" }] }),
      }),
    );

    expect(res.status).toBe(200);
    const task = (addJobToQueue as jest.Mock).mock.calls[0][0];
    expect(task.testScripts.map((t: { id: string }) => t.id)).toEqual(["saved-test"]);
  });

  it("sends a test without a script too, so the run cannot pass without it, unless no test has one", async () => {
    const run = () =>
      POST(new NextRequest("http://localhost/api/jobs/run", { method: "POST", body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "x" }] }) }));
    const stored = (id: string, script: string) => [{ id, title: "T", script, type: "browser" }];
    (addJobToQueue as jest.Mock).mockClear();
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "playwright", name: "J" }];
    tables.jobTests = [{ id: "t1" }, { id: "t2" }];

    testLookups = [stored("t1", "script"), stored("t2", "")];
    expect((await run()).status).toBe(200);
    const task = (addJobToQueue as jest.Mock).mock.calls[0][0];
    expect(task.testScripts).toEqual([
      expect.objectContaining({ id: "t1", script: "script" }),
      expect.objectContaining({ id: "t2", script: "" }),
    ]);

    testLookups = [stored("t1", ""), stored("t2", "")];
    expect((await run()).status).toBe(400);
    expect(addJobToQueue).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorDetails: "No valid test scripts found for the job." }),
    );
  });

  it("settles the job's own status when its run never reaches a worker, and as soon as the run exists", async () => {
    const run = () =>
      POST(new NextRequest("http://localhost/api/jobs/run", { method: "POST", body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "x" }] }) }));
    const order: string[] = [];
    mockSet.mockImplementation((v: { status?: string }) => order.push(`run ${v.status}`));
    jest.mocked(syncJobStatusFromRuns).mockClear().mockImplementation(async () => void order.push("job settled"));
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "playwright", name: "J" }];
    tables.jobTests = [{ id: "saved-test" }];
    tables.tests = [{ id: "saved-test", title: "Saved", script: "s", type: "browser" }];

    jest.mocked(addJobToQueue).mockRejectedValueOnce(new Error("queue down"));
    expect((await run()).status).toBe(500);
    tables.tests = [];
    expect((await run()).status).toBe(400);
    expect(order).toEqual(["job settled", "run failed", "job settled", "job settled", "run failed", "job settled"]);
    expect(syncJobStatusFromRuns).toHaveBeenLastCalledWith(db, JOB_ID);

    tables.tests = [{ id: "saved-test", title: "Saved", script: "s", type: "browser" }];
    expect((await run()).status).toBe(200);
    expect(syncJobStatusFromRuns).toHaveBeenCalledTimes(5);
    mockSet.mockReset();
  });

  it("answers 503 AGENT_WORKERS_PENDING with Retry-After when the queue gate refuses an agent test", async () => {
    const { ExecutionQueueError } = jest.requireActual("@/lib/execution-errors");
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "playwright", name: "J" }];
    tables.jobTests = [{ id: "saved-test" }];
    tables.tests = [{ id: "saved-test", title: "Saved", script: "s", type: "agent" }];
    (addJobToQueue as jest.Mock).mockRejectedValueOnce(new ExecutionQueueError("agent_workers_pending", "pending"));

    const res = await POST(new NextRequest("http://localhost/api/jobs/run", { method: "POST", body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "x" }] }) }));

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect((await res.json()).code).toBe("AGENT_WORKERS_PENDING");
  });

  it("rejects a legacy k6 job with several tests instead of queuing only the first", async () => {
    const { validateK6Script } = jest.requireMock("@/lib/k6-validator");
    const { addK6JobToQueue } = jest.requireMock("@/lib/queue");
    (validateK6Script as jest.Mock).mockReturnValue({ valid: true });
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "k6", name: "J" }];
    tables.jobTests = [{ id: "t1" }, { id: "t2" }];
    tables.tests = [{ id: "t1", title: "Perf", script: "s", type: "performance" }];

    const res = await POST(new NextRequest("http://localhost/api/jobs/run", { method: "POST", body: JSON.stringify({ jobId: JOB_ID, trigger: "manual", tests: [{ id: "x" }] }) }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("k6 jobs support exactly one performance test");
    expect(addK6JobToQueue).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorDetails: "k6 jobs support exactly one performance test" }),
    );
  });
});
