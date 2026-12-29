/** @jest-environment node */

jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), query: { projects: { findFirst: jest.fn() } } } }));
jest.mock("@/db/schema", () => ({ reports: {}, runs: {}, projects: {} }));
jest.mock("@/lib/deletion/visibility", () => ({ liveRunOfLiveJob: jest.fn() }));
jest.mock("@/lib/s3-proxy", () => ({ fetchFromS3: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ hasPermissionForUser: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn() }));
jest.mock("@/lib/test-results-access", () => ({
  getPermissionResource: () => "run",
  getReportCacheControl: () => "no-store",
  resolveAccessContext: jest.fn(),
}));

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { requireUserAuthContext } from "@/lib/auth-context";
import { CLOUD_RUN_FAILURE_REASON } from "@/lib/run-failure-reason";
import { GET } from "./route";

const raw = "Unable to verify Kubernetes execution state: connect ECONNREFUSED 10.43.0.1:443";

let runQuery: unknown;

// First select reads the (empty) reports table; the second reads the run that ended without a report.
function mockRun(run: Record<string, unknown>) {
  (db.select as jest.Mock)
    .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => Promise.resolve([]) }) }) })
    .mockReturnValueOnce({
      from: () => ({ where: (condition: unknown) => (runQuery = condition, { orderBy: () => ({ limit: () => Promise.resolve([{ id: "run-id", projectId: "p", jobId: "j", metadata: null, ...run }]) }) }) }),
    });
}

const get = () => GET(new Request("https://app.example/api/test-results/run-id/report/index.html"));

describe("report proxy for a run that ended without a report", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SELF_HOSTED;
    jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: "u" } as Awaited<ReturnType<typeof requireUserAuthContext>>);
    jest.mocked(hasPermissionForUser).mockResolvedValue(true);
    (db.query.projects.findFirst as jest.Mock).mockResolvedValue({ organizationId: "org" });
  });

  it("does not return raw infrastructure text on Cloud", async () => {
    mockRun({ status: "failed", errorDetails: raw });
    const response = await get();
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(body.details).toBe(CLOUD_RUN_FAILURE_REASON);
    expect(JSON.stringify(body)).not.toContain("10.43.0.1");
  });

  it("does not look for a run by an id that is not a UUID, which Postgres refuses", async () => {
    mockRun({ status: "failed", errorDetails: raw });
    await get();
    const { sql, params } = new PgDialect().sqlToQuery(runQuery as SQL);
    expect(params).toContain("run-id");
    expect(sql).toContain("->>'testId' = $");
    expect(sql).not.toContain('"runs"."id" = $');
  });

  it("keeps the app's own failure text on Cloud", async () => {
    mockRun({ status: "failed", errorDetails: "No valid test scripts found for the job." });
    expect((await (await get()).json()).details).toBe("No valid test scripts found for the job.");
  });

  it("shows the stored text when self-hosted", async () => {
    process.env.SELF_HOSTED = "true";
    mockRun({ status: "failed", errorDetails: raw });
    expect((await (await get()).json()).details).toBe(raw);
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
