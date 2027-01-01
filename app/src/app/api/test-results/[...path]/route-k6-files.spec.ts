/** @jest-environment node */

jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/deletion/visibility", () => ({ liveRunOfLiveJob: jest.fn() }));
jest.mock("@/lib/s3-proxy", () => ({ fetchFromS3: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ hasPermissionForUser: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn() }));
jest.mock("@/lib/report-results-utils", () => ({
  buildTimeoutResponse: () => null,
  isCancellationError: () => false,
  resolveExecutionErrorDetails: async () => ({ status: "error", errorDetails: "k6 exited with code 107 before producing a summary" }),
}));
jest.mock("@/lib/test-results-access", () => ({
  getPermissionResource: () => "run",
  getReportCacheControl: () => "no-store",
  resolveAccessContext: jest.fn(async () => ({ organizationId: "org", projectId: "p" })),
}));

import { db } from "@/utils/db";
import { k6PerformanceRuns, runs } from "@/db/schema";
import { fetchFromS3 } from "@/lib/s3-proxy";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { requireUserAuthContext } from "@/lib/auth-context";
import { GET } from "./route";

const RUN = "0198c1de-0000-7000-8000-000000000001";
const LOG = "SyntaxError: Unexpected token\n\n[stderr]\nmy own line";
const WORKER_ERROR = "connect ECONNREFUSED 10.43.0.1:443";
const originalSelfHosted = process.env.SELF_HOSTED;

let report: Record<string, unknown>;
let stored: Map<unknown, string>;

const get = (file: string, headers?: HeadersInit) => GET(new Request(`https://app.example/api/test-results/${RUN}/${file}`, { headers }));

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SELF_HOSTED = "false";
  report = { entityType: "k6_job", s3Url: null, reportPath: `${RUN}/report`, status: "error" };
  stored = new Map();
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: "u" } as Awaited<ReturnType<typeof requireUserAuthContext>>);
  jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  jest.mocked(db.select as jest.Mock).mockImplementation((columns: Record<string, unknown>) => ({
    from: () => ({
      where: () => ({ orderBy: async () => [report] }),
      leftJoin: () => ({ where: () => ({ limit: async () => [{ url: stored.get(columns.url) ?? null }] }) }),
    }),
  }));
  jest.mocked(fetchFromS3).mockImplementation(async () => new Response(`${LOG}\n\n[stderr]\n${WORKER_ERROR}`, { headers: { "Content-Type": "text/plain", "Content-Length": "999", ETag: "x" } }));
});
afterAll(() => {
  if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = originalSelfHosted;
});

describe("files of a k6 run that has no index.html", () => {
  it.each(["console.log", "report/console.log"])("opens %s without the worker's own error on Cloud", async (file) => {
    stored.set(runs.logsS3Url, `https://storage.example/k6-jobs/${RUN}/report/console.log`);
    const response = await get(file, { range: "bytes=0-5" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(LOG);
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("etag")).toBeNull();
    // A part of the log could not be cut, so it is read whole.
    expect(fetchFromS3).toHaveBeenCalledWith("k6-jobs", `${RUN}/report/console.log`, { range: undefined });
  });

  it("keeps a log that has no such text as it is", async () => {
    stored.set(runs.logsS3Url, `https://storage.example/k6-jobs/${RUN}/report/console.log`);
    jest.mocked(fetchFromS3).mockResolvedValue(new Response("SyntaxError"));
    expect(await (await get("console.log")).text()).toBe("SyntaxError");
  });

  it("shows the whole log when self-hosted", async () => {
    process.env.SELF_HOSTED = "true";
    stored.set(runs.logsS3Url, `https://storage.example/k6-jobs/${RUN}/report/console.log`);
    expect(await (await get("console.log")).text()).toContain(WORKER_ERROR);
  });

  it.each([
    ["summary.json", k6PerformanceRuns.summaryS3Url],
    ["report/report.html", k6PerformanceRuns.reportS3Url],
  ])("opens %s from its own stored location", async (file, column) => {
    stored.set(column, `https://storage.example/k6-jobs/${RUN}/report/any`);
    expect((await get(file)).status).toBe(200);
    expect(fetchFromS3).toHaveBeenCalledWith("k6-jobs", `${RUN}/report/${file.replace("report/", "")}`, expect.anything());
  });

  it.each(["", "report/index.html", "summary.json", "data/other.txt"])("does not open %s, which was not stored", async (file) => {
    stored.set(runs.logsS3Url, `https://storage.example/k6-jobs/${RUN}/report/console.log`);
    expect((await get(file)).status).toBe(500);
    expect(fetchFromS3).not.toHaveBeenCalled();
  });

  it("answers 403 for a user who may not see the run", async () => {
    stored.set(runs.logsS3Url, `https://storage.example/k6-jobs/${RUN}/report/console.log`);
    jest.mocked(hasPermissionForUser).mockResolvedValue(false);
    expect((await get("console.log")).status).toBe(403);
    expect(fetchFromS3).not.toHaveBeenCalled();
  });

  it("leaves a Playwright run without a report closed", async () => {
    report.entityType = "job";
    stored.set(runs.logsS3Url, `https://storage.example/jobs/${RUN}/report/console.log`);
    expect((await get("console.log")).status).toBe(500);
    expect(fetchFromS3).not.toHaveBeenCalled();
  });
});
