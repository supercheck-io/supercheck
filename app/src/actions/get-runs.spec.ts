jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/rbac/middleware", () => ({ requireAuth: jest.fn(async () => ({ user: { id: "user" } })), getUserRole: jest.fn(async () => "project_viewer"), hasPermissionForUser: jest.fn() }));
jest.mock("@/lib/agent-test/run-is-agent", () => ({ isAgentRun: jest.fn(async () => true) }));
import { db } from "@/utils/db";
import { isAgentRun } from "@/lib/agent-test/run-is-agent";
import { projects, reports, tests } from "@/db/schema";
import { PgDialect } from "drizzle-orm/pg-core";
import { hasPermissionForUser, requireAuth, getUserRole } from "@/lib/rbac/middleware";
import { getRun } from "./get-runs";

describe("run history authorization", () => {
  const run = { id: "run", jobId: null, projectId: "project", organizationId: "org", status: "passed", startedAt: new Date() };
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(requireAuth).mockResolvedValue({ userId: "user", user: { id: "user" } } as never);
    jest.mocked(getUserRole).mockResolvedValue("project_viewer" as never);
    const query = { from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [run]) };
    jest.mocked(db.select).mockReturnValue(query as never);
    jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  });
  it("returns null for a run outside the scoped project, even for a super admin (SC-374)", async () => {
    jest.mocked(getUserRole).mockResolvedValue("super_admin" as never);
    expect(await getRun("run", { projectId: "another-project" })).toBeNull();
    expect(await getRun("run", { projectId: "project" })).not.toBeNull();
  });
  it("derives ownership from the project and authorizes playground runs with no job", async () => {
    expect(await getRun("run")).not.toBeNull();
    expect(db.select).toHaveBeenCalledWith(expect.objectContaining({ organizationId: projects.organizationId, projectId: projects.id }));
    expect(hasPermissionForUser).toHaveBeenCalledWith("user", "run", "view", { organizationId: "org", projectId: "project" });
  });
  it("returns the server-computed isAgentRun, scoped to the run's project and test", async () => {
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, metadata: { testId: "t1", testType: "agent" } }]) } as never);
    expect((await getRun("run"))?.isAgentRun).toBe(true);
    expect(isAgentRun).toHaveBeenCalledWith({ jobId: null, testId: "t1", testType: "agent", projectId: "project" });
  });
  it("titles a single-test run after its test and counts that one test", async () => {
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, testTitle: "Support bot", metadata: { testId: "t1" } }]) } as never);
    expect(await getRun("run")).toMatchObject({ jobId: null, jobName: "Support bot", testCount: 1 });
  });
  it.each([["performance", "k6"], ["browser", undefined]])("gives a single %s test run jobType %p", async (testType, jobType) => {
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, jobType: null, testTitle: "Rates", metadata: { testId: "t1", testType } }]) } as never);
    expect((await getRun("run"))?.jobType).toBe(jobType);
  });
  it("counts the tests the run executed, not the job's current links", async () => {
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, jobId: "job", metadata: { testStatuses: { a: "passed", b: "failed" } } }]) } as never);
    expect(await getRun("run")).toMatchObject({ testCount: 2 });
  });

  it("counts an unsaved playground test and gives it a title", async () => {
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, testTitle: null, metadata: { testId: "unsaved" } }]) } as never);
    expect(await getRun("run")).toMatchObject({ jobName: "Playground test", testCount: 1 });
  });
  it("joins the test by uuid so the primary key index is usable, and ignores malformed metadata", async () => {
    const leftJoin = jest.fn().mockReturnThis();
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin, where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [run]) } as never);
    await getRun("run");
    const condition = leftJoin.mock.calls.find(([table]) => table === tests)?.[1];
    const { sql: text } = new PgDialect().sqlToQuery(condition);
    expect(text).not.toContain("::text");
    expect(text).toContain("::uuid");
    expect(text).toContain("~*");
    expect(text).toContain("project_id");
  });
  it("shows no duration for a blocked run, whose timestamps are only queue time", async () => {
    const queued = new Date("2026-01-01T10:00:00Z");
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, status: "blocked", durationMs: 0, startedAt: queued, completedAt: new Date("2026-01-01T10:04:00Z") }]) } as never);
    expect((await getRun("run"))?.duration).toBeNull();
  });
  it("counts no tests for a run with neither job nor test", async () => {
    expect(await getRun("run")).toMatchObject({ jobName: undefined, testCount: 0 });
  });
  it("does not expose a run to a user without project permission", async () => {
    jest.mocked(hasPermissionForUser).mockResolvedValue(false);
    await expect(getRun("run")).rejects.toThrow("Failed to fetch run");
  });

  it("looks a run's report up under every report entity type and hides the stored text when there is none", async () => {
    const leftJoin = jest.fn().mockReturnThis();
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin, where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, status: "failed", errorDetails: "connect ECONNREFUSED 10.43.0.1:443", reportUrl: null }]) } as never);
    const response = await getRun("run");
    const reportJoin = leftJoin.mock.calls.find(([table]) => table === reports)?.[1];
    expect(new PgDialect().sqlToQuery(reportJoin).params).toEqual(expect.arrayContaining(["job", "k6_job", "test", "k6_test"]));
    expect(response?.errorDetails).not.toContain("10.43.0.1");
  });
  it("returns the app report route, never the stored storage URL", async () => {
    jest.mocked(db.select).mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn(async () => [{ ...run, status: "failed", errorDetails: "expect failed", reportUrl: "http://rustfs:9000/b/run/report/index.html" }]) } as never);
    const response = await getRun("run");
    expect(response?.reportUrl).toBe("/api/test-results/run/report/index.html");
    expect(response?.errorDetails).toBe("expect failed"); // hasReport still follows the stored value
  });
});

// Cloud is the mode these specs assert; a developer's .env may set SELF_HOSTED=true.
const originalSelfHosted = process.env.SELF_HOSTED;
beforeAll(() => {
  process.env.SELF_HOSTED = "false";
});
afterAll(() => {
  if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = originalSelfHosted;
});
