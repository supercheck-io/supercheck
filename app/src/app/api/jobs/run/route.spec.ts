/** @jest-environment node */

import { NextRequest } from "next/server";
import { jobs, jobTests, tests } from "@/db/schema";

const mockSet = jest.fn();
const tables: Record<string, unknown[]> = {};
const rowsFor = (t: unknown) =>
  t === jobs ? tables.jobs : t === jobTests ? tables.jobTests : t === tests ? tables.tests : [];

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
jest.mock("@/lib/execution-rate-limiter", () => ({ checkExecutionRateLimit: jest.fn().mockResolvedValue({ allowed: true }) }));

import { POST } from "./route";
import { addJobToQueue } from "@/lib/queue";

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
    const { decodeTestScript } = jest.requireMock("@/lib/job-execution-utils");
    (addJobToQueue as jest.Mock).mockClear();
    tables.jobs = [{ organizationId: "org-1", projectId: "p1", jobType: "playwright", name: "J" }];
    tables.jobTests = [{ id: "t1" }, { id: "t2" }];
    // Nothing stored: the route must not skip the row before decoding it.
    tables.tests = [{ id: "t1", title: "T", script: null, type: "browser" }];

    (decodeTestScript as jest.Mock).mockResolvedValueOnce("script").mockResolvedValueOnce("");
    expect((await run()).status).toBe(200);
    const task = (addJobToQueue as jest.Mock).mock.calls[0][0];
    expect(task.testScripts).toEqual([
      expect.objectContaining({ id: "t1", script: "script" }),
      expect.objectContaining({ id: "t2", script: "" }),
    ]);

    (decodeTestScript as jest.Mock).mockResolvedValueOnce("").mockResolvedValueOnce("");
    expect((await run()).status).toBe(400);
    expect(addJobToQueue).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorDetails: "No valid test scripts found for the job." }),
    );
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
