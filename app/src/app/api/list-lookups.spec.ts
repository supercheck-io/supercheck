/** @jest-environment node */
// The lists' follow-up lookups do not depend on each other, so none may wait for another to finish.
const mockSelect = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: (...args: unknown[]) => mockSelect(...args), selectDistinctOn: (...args: unknown[]) => mockSelect(...args) } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ userId: "user", organizationId: "org", project: { id: "project", userRole: "org_admin" } })),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true, getUserOrgRole: jest.fn() }));
jest.mock("@/lib/job-scheduler", () => ({}));
jest.mock("@/lib/server-actions/update-job", () => {
  const { z } = jest.requireActual("zod");
  return { updateJob: jest.fn(), jobNameSchema: z.string(), jobDescriptionSchema: z.string(), MAX_JOB_TESTS: 50 };
});
const mockLoadCreators = jest.fn(async () => () => ({ createdByName: null, createdByImage: null }));
jest.mock("@/lib/creators", () => ({ loadCreators: () => mockLoadCreators() }));
const mockInMaintenance = jest.fn(async () => new Set());
jest.mock("@/lib/maintenance/predicate", () => ({ monitorsInMaintenance: () => mockInMaintenance() }));
const mockCapacity = jest.fn();
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkCapacityLimits: () => mockCapacity() }));

import { jobs, jobTests, monitors, monitorTags, runs, testTags } from "@/db/schema";
import { GET as listMonitors } from "./monitors/route";
import { GET as listJobs } from "./jobs/route";
import { GET as listRunning } from "./executions/running/route";

const started: unknown[] = [];
let release: () => void;
/** Answers each table with its rows; the `held` table's query stays pending until released. */
function database(rows: Map<unknown, unknown[]>, held?: unknown) {
  const gate = new Promise<void>((resolve) => { release = resolve; });
  mockSelect.mockImplementation((columns?: Record<string, unknown>) => {
    let table: unknown;
    const query: Record<string, unknown> = {};
    query.from = (from: unknown) => { table = from; return query; };
    for (const method of ["innerJoin", "innerJoinLateral", "leftJoin", "where", "orderBy", "limit", "unionAll", "offset", "as"]) query[method] = () => query;
    query.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
      started.push(table);
      const result = columns && Object.keys(columns).join() === "count" ? [{ count: 1 }] : rows.get(table) ?? [];
      return (table === held ? gate.then(() => result) : Promise.resolve(result)).then(resolve, reject);
    };
    return query;
  });
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => { jest.clearAllMocks(); started.length = 0; });

it.each(["", "?page=1"])("monitors%s: creators and maintenance load while tags are loading", async (query) => {
  database(new Map([[monitors, [{ id: "m1", type: "http_request", target: "https://example.com", config: null, createdByUserId: "user" }]]]), monitorTags);
  const response = listMonitors(new Request(`http://localhost/api/monitors${query}`));
  await settle();
  expect(started).toContain(monitorTags);
  expect(mockLoadCreators).toHaveBeenCalledTimes(1);
  expect(mockInMaintenance).toHaveBeenCalledTimes(1);
  release();
  expect((await response).status).toBe(200);
});

it("jobs: creators load while test tags are loading", async () => {
  database(new Map<unknown, unknown[]>([
    [jobs, [{ id: "j1", name: "Job", createdByUserId: "user" }]],
    [jobTests, [{ jobId: "j1", testId: "t1", title: "Test" }]],
  ]), testTags);
  const response = listJobs(new Request("http://localhost/api/jobs"));
  await settle();
  expect(started).toContain(testTags);
  expect(mockLoadCreators).toHaveBeenCalledTimes(1);
  release();
  expect((await response).status).toBe(200);
});

it("running executions: runs load while the plan's capacity is loading", async () => {
  database(new Map());
  let capacity!: (value: unknown) => void;
  mockCapacity.mockReturnValue(new Promise((resolve) => { capacity = resolve; }));
  const response = listRunning();
  await settle();
  expect(started).toContain(runs);
  capacity({ runningCapacity: 3, queuedCapacity: 30 });
  await expect((await response).json()).resolves.toMatchObject({ runningCapacity: 3, queuedCapacity: 30 });
});
