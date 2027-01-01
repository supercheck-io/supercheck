/** @jest-environment node */
const rows: unknown[] = [];
const counts: unknown[] = [];
// Both queries end in limit() (run row) or where() (job test count); the chain resolves whichever is awaited last.
const chain = (result: () => unknown[]) => {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "leftJoin", "innerJoin"]) c[m] = () => c;
  c.where = () => Object.assign(Promise.resolve(result()), { limit: async () => result() });
  return c;
};
jest.mock("@/utils/db", () => ({
  db: { select: jest.fn((fields: Record<string, unknown>) => chain(() => ("count" in fields ? counts : rows))) },
}));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ organizationId: "org", project: { id: "p" } })),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/resource-deletion/run", () => ({ deleteRunWithContext: jest.fn() }));
jest.mock("@/lib/agent-test/run-is-agent", () => ({ isAgentRun: jest.fn(async () => true) }));
import { isAgentRun } from "@/lib/agent-test/run-is-agent";
import { GET } from "./route";

const get = () =>
  GET(new Request("http://localhost/api/runs/x"), { params: Promise.resolve({ runId: "019a0000-0000-7000-8000-000000000001" }) });

beforeEach(() => {
  rows.length = 0;
  counts.length = 0;
});

it("counts the tests the run executed, not the job's current links", async () => {
  rows.push({ id: "r", jobId: "j", testStatuses: { a: "passed", b: "failed" } });
  counts.push({ count: 5 });
  const body = await (await get()).json();
  expect(body.testCount).toBe(2);
  expect(body).not.toHaveProperty("testStatuses");
});

it("reports one test and a report url for a single-test run", async () => {
  rows.push({ id: "r", jobId: null, testId: "t1", reportUrl: "s3://x" });
  const body = await (await get()).json();
  expect(body.testCount).toBe(1);
  expect(body.reportUrl).toBe("/api/test-results/r/report/index.html");
});

it("counts the job's tests for a job run", async () => {
  rows.push({ id: "r", jobId: "j", testId: null, reportUrl: null });
  counts.push({ count: 3 });
  expect((await (await get()).json()).testCount).toBe(3);
});

it("adds the server-computed isAgentRun, scoped to the caller's project", async () => {
  rows.push({ id: "r", jobId: "j", testId: null, testType: "agent", reportUrl: null });
  const body = await (await get()).json();
  expect(body.isAgentRun).toBe(true);
  expect(body).not.toHaveProperty("testType");
  expect(isAgentRun).toHaveBeenCalledWith({ jobId: "j", testId: null, testType: "agent", projectId: "p" });
});

it("flags a user-cancelled run, which is stored as status error", async () => {
  rows.push({ id: "r", jobId: null, testId: "t1", reportUrl: null, status: "error", errorDetails: "Cancellation requested by user" });
  expect((await (await get()).json()).cancelled).toBe(true);
  rows.length = 0;
  rows.push({ id: "r", jobId: null, testId: "t1", reportUrl: null, status: "error", errorDetails: "boom" });
  expect((await (await get()).json()).cancelled).toBe(false);
  // Still stopping: the marker is written before the run ends
  rows.length = 0;
  rows.push({ id: "r", jobId: null, testId: "t1", reportUrl: null, status: "running", errorDetails: "Cancellation requested by user" });
  expect((await (await get()).json())).toMatchObject({ status: "running", cancelled: false });
});

it("links the run's console log through the access-controlled artifact route, never the storage URL", async () => {
  rows.push({ id: "r", jobId: "j", testId: null, reportUrl: "s3://b/r/report", logsS3Url: "http://rustfs:9000/b/r/console.log" });
  counts.push({ count: 1 });
  const body = await (await get()).json();
  expect(body.logsUrl).toBe("/api/test-results/r/console.log");
  expect(JSON.stringify(body)).not.toContain("rustfs:9000");
  expect(body).not.toHaveProperty("logsS3Url");
  rows.length = 0;
  rows.push({ id: "r", jobId: "j", testId: null, reportUrl: "s3://b/r/report", logsS3Url: null });
  expect((await (await get()).json()).logsUrl).toBeNull();
  // A k6 run that crashed before its summary has a log and no report.
  rows.length = 0;
  rows.push({ id: "r", jobId: "j", testId: null, reportUrl: null, logsS3Url: "http://rustfs:9000/b/r/console.log" });
  expect(await (await get()).json()).toMatchObject({ logsUrl: "/api/test-results/r/console.log", reportUrl: null });
});
