import JobDetailPage, { generateMetadata } from "./page";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const mockSelect = jest.fn();
const mockNotFound = jest.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});
const mockHasPermission = jest.fn(async () => true);

jest.mock("@/utils/db", () => ({ db: { select: (...args: unknown[]) => mockSelect(...args) } }));
jest.mock("next/navigation", () => ({ notFound: () => mockNotFound() }));
jest.mock("@/lib/rbac/middleware", () => ({ hasPermissionForUser: (...a: unknown[]) => mockHasPermission(...(a as [])) }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: async () => ({ userId: "u1", organizationId: "o1", project: { id: "p-active" } }),
}));
jest.mock("@/components/jobs/job-detail", () => ({ JobDetail: () => null }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));

const JOB_ID = "018f0000-0000-7000-8000-000000000417";
const params = (id: string) => ({ params: Promise.resolve({ id }) });

// A drizzle query chain: every builder method returns the chain, and awaiting it yields `rows`. Records its where.
const wheres: SQL[] = [];
const chain = (rows: unknown[]) => {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "leftJoin", "innerJoin", "orderBy", "limit"]) c[m] = () => c;
  c.where = (w: SQL) => {
    wheres.push(w);
    return c;
  };
  c.then = (resolve: (v: unknown) => unknown) => resolve(rows);
  return c;
};

const jobRow = (projectId: string) => ({
  id: JOB_ID,
  name: "Storefront regression",
  description: null,
  cronSchedule: "0 */6 * * *",
  status: "passed",
  jobType: "playwright",
  lastRunAt: null,
  nextRunAt: null,
  createdAt: new Date("2026-11-01T00:00:00Z"),
  updatedAt: null,
  projectId,
  organizationId: "o1",
  alertConfig: { enabled: true },
});

beforeEach(() => {
  jest.clearAllMocks();
  wheres.length = 0;
});

it.each(["abc", "0"])("treats %p as not found without querying the database", async (id) => {
  await expect(generateMetadata(params(id))).resolves.toEqual({ title: "Job Not Found | Supercheck" });
  await expect(JobDetailPage(params(id))).rejects.toThrow("NEXT_NOT_FOUND");
  expect(mockSelect).not.toHaveBeenCalled();
});

it("renders not found for an unknown or deleting job", async () => {
  mockSelect.mockReturnValueOnce(chain([]));
  await expect(JobDetailPage(params(JOB_ID))).rejects.toThrow("NEXT_NOT_FOUND");
  // liveJob(): a job being deleted is not found either.
  expect(new PgDialect().sqlToQuery(wheres[0]).sql).toContain('"jobs"."deleting_at" is null');
});

it("renders not found for a job in another project and never checks permissions", async () => {
  mockSelect.mockReturnValueOnce(chain([jobRow("p-other")]));
  await expect(JobDetailPage(params(JOB_ID))).rejects.toThrow("NEXT_NOT_FOUND");
  expect(mockHasPermission).not.toHaveBeenCalled();
  expect(mockSelect).toHaveBeenCalledTimes(1);
});

it("renders not found when the user may not view jobs", async () => {
  mockSelect.mockReturnValueOnce(chain([jobRow("p-active")]));
  mockHasPermission.mockResolvedValueOnce(false);
  await expect(JobDetailPage(params(JOB_ID))).rejects.toThrow("NEXT_NOT_FOUND");
  expect(mockHasPermission).toHaveBeenCalledWith("u1", "job", "view", { organizationId: "o1", projectId: "p-active" });
  expect(mockSelect).toHaveBeenCalledTimes(1);
});

it("summarises a job that has never run", async () => {
  mockSelect
    .mockReturnValueOnce(chain([{ ...jobRow("p-active"), name: "A job name that is longer than thirty characters" }]))
    .mockReturnValueOnce(chain([]))
    .mockReturnValueOnce(chain([{ total: 0, finished: 0, passed: 0, avgMs: null }]))
    .mockReturnValueOnce(chain([]))
    .mockReturnValueOnce(chain([]));
  type El = { props: { children: El | El[] } & Record<string, unknown> };
  const page = (await JobDetailPage(params(JOB_ID))) as unknown as El;
  const [crumbs, card] = page.props.children as El[];
  expect((crumbs.props.items as Array<{ label: string }>)[2].label).toBe("A job name that is longer than...");
  const detail = ((card.props.children as El).props.children as El).props as unknown as { summary: unknown };
  expect(detail.summary).toEqual({ runs30d: 0, finished30d: 0, passed30d: 0, avgDurationMs: null, lastRun: null, chart: [] });
});

describe("a job in the active project", () => {
  beforeEach(() => {
    mockSelect
      .mockReturnValueOnce(chain([jobRow("p-active")]))
      .mockReturnValueOnce(chain([{ id: "t1", title: "Checkout", type: "browser" }]))
      .mockReturnValueOnce(chain([{ total: "5", finished: "4", passed: "3", avgMs: "61500.5" }]))
      .mockReturnValueOnce(
        chain([
          { id: "r2", status: "error", at: "2026-11-30T12:00:00Z", durationMs: 1000 },
          { id: "r1", status: "passed", at: "2026-11-30T06:00:00Z", durationMs: 2000 },
        ]),
      )
      .mockReturnValueOnce(chain([{ id: "r3", status: "error", at: "2026-12-01T00:00:00Z", cancelled: true }]));
  });

  it("uses the job name as the title", async () => {
    await expect(generateMetadata(params(JOB_ID))).resolves.toEqual({ title: "Storefront regression | Jobs | Supercheck" });
  });

  it("scopes tests and runs to the active project and summarises the runs", async () => {
    // generateMetadata and the page share one cached load; call the loader through the page.
    type El = { props: { children: El | El[] } & Record<string, unknown> };
    const page = (await JobDetailPage(params(JOB_ID))) as unknown as El;
    expect(mockNotFound).not.toHaveBeenCalled();
    // <div> -> [breadcrumbs, <Card>] -> <CardContent> -> <JobDetail>
    const card = (page.props.children as El[])[1];
    const detail = ((card.props.children as El).props.children as El).props as unknown as {
      initialJob: { tests: Array<{ id: string }>; alertConfig: unknown };
      summary: Record<string, unknown>;
    };
    expect(detail.initialJob.tests.map((t) => t.id)).toEqual(["t1"]);
    // The header's alerts on/off reads the job's alert settings.
    expect(detail.initialJob.alertConfig).toEqual({ enabled: true });
    expect(detail.summary).toMatchObject({
      runs30d: 5,
      finished30d: 4,
      passed30d: 3,
      avgDurationMs: 61500.5,
      // A user cancellation is stored as an error run; it shows as cancelled.
      lastRun: { id: "r3", status: "cancelled", at: "2026-12-01T00:00:00.000Z" },
    });
    // Oldest first, errors drawn as failures.
    expect(detail.summary.chart).toEqual([
      expect.objectContaining({ id: "r1", outcome: "passed" }),
      expect.objectContaining({ id: "r2", outcome: "failed", status: "error" }),
    ]);

    const dialect = new PgDialect();
    const [, testsWhere, ...runWheres] = wheres.map((w) => dialect.sqlToQuery(w));
    expect(testsWhere.sql).toContain('"tests"."project_id" = $');
    expect(testsWhere.params).toContain("p-active");
    expect(runWheres).toHaveLength(3);
    for (const { sql, params } of runWheres) {
      expect(sql).toContain('"runs"."job_id" = $');
      expect(sql).toContain('"runs"."project_id" = $');
      expect(params).toEqual(expect.arrayContaining([JOB_ID, "p-active"]));
    }
  });
});
