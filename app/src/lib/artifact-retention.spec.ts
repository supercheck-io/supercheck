/** @jest-environment node */
import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import { Queue, Worker } from "bullmq";
import type Redis from "ioredis";
import { S3Client, HeadBucketCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { db } from "@/utils/db";
import { executionEntitlements, monitorResults, reports, runs, sreServiceResources } from "@/db/schema";
import { isPolarEnabled } from "./feature-flags";
import { createS3CleanupService } from "./s3-cleanup";
import { DataLifecycleService, MonitorResultsCleanupStrategy, JobRunsCleanupStrategy, PlaygroundArtifactsCleanupStrategy } from "./data-lifecycle-service";

jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), delete: jest.fn(), update: jest.fn(), transaction: jest.fn() } }));
jest.mock("./feature-flags", () => ({ isPolarEnabled: jest.fn() }));
jest.mock("./monitor-aggregation-service", () => ({ monitorAggregationService: {} }));
jest.mock("./s3-cleanup", () => ({ createS3CleanupService: jest.fn() }));
jest.mock("@aws-sdk/client-s3", () => ({ ...jest.requireActual("@aws-sdk/client-s3"), S3Client: jest.fn() }));
jest.mock("bullmq", () => ({
  Queue: jest.fn().mockImplementation(() => ({
    getJobSchedulers: jest.fn().mockResolvedValue([]), add: jest.fn().mockResolvedValue({}),
  })),
  QueueEvents: jest.fn(),
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn() })),
}));

const monitorConfig = { entityType: "monitor_results" as const, enabled: true, cronSchedule: "0 2 * * *", retentionDays: 30, batchSize: 10, maxRecordsPerRun: 10 };
const jobConfig = { ...monitorConfig, entityType: "job_runs" as const, retentionDays: 90 };
const oldCreatedAt = "2026-01-01 00:00:00.123456";
const s3Success = { success: true, deletedObjects: ["test-ab12/report/index.html"], failedObjects: [], totalAttempted: 1 };

describe("Artifact retention strategies", () => {
  const deleteReports = jest.fn();
  const deleteObjectsBatch = jest.fn();
  const getFailedReportEntityIds = jest.fn();
  const send = jest.fn();
  let selections: unknown[][];
  let predicates: SQL[];
  let limits: number[];
  let orderings: SQL[][];
  let events: string[];
  const deleteWhere = jest.fn();
  const updateSet = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    selections = [];
    predicates = [];
    limits = [];
    orderings = [];
    events = [];
    jest.mocked(isPolarEnabled).mockReturnValue(true);
    jest.mocked(db.select).mockImplementation(() => {
      // Retention also asks which organizations are on an active free trial. These tests are about artifact
      // cleanup, not trials, so that lookup answers "none" without using up the staged results below.
      let onTrialLookup = false;
      const query: {
        from: (table?: unknown) => typeof query;
        where: (condition: SQL) => typeof query;
        limit: (limit: number) => typeof query;
        orderBy: (...columns: SQL[]) => typeof query;
        for: (mode: string) => Promise<unknown[]>;
        as: (alias: string) => { isStatusChange: typeof monitorResults.isStatusChange };
        then: (resolve: (rows: unknown[]) => unknown) => Promise<unknown>;
      } = {
        from: jest.fn((table?: unknown) => { onTrialLookup = table === executionEntitlements; return query; }),
        where: jest.fn((condition: SQL) => { if (!onTrialLookup) predicates.push(condition); return query; }),
        limit: jest.fn((limit: number) => { limits.push(limit); return query; }),
        orderBy: jest.fn((...columns: SQL[]) => { orderings.push(columns); return query; }),
        for: jest.fn().mockResolvedValue([]),
        as: jest.fn(() => ({ isStatusChange: monitorResults.isStatusChange })),
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(onTrialLookup ? [] : selections.shift() || []).then(resolve),
      };
      return query as unknown as ReturnType<typeof db.select>;
    });
    deleteWhere.mockResolvedValue(undefined);
    jest.mocked(db.delete).mockImplementation(table => {
      events.push(table === reports ? "delete-reports" : table === runs ? "delete-runs" : table === sreServiceResources ? "delete-links" : "delete-results");
      return { where: deleteWhere } as unknown as ReturnType<typeof db.delete>;
    });
    updateSet.mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    jest.mocked(db.update).mockImplementation(() => ({ set: updateSet }) as unknown as ReturnType<typeof db.update>);
    jest.mocked(db.transaction).mockImplementation(async callback => callback(db as unknown as Parameters<typeof callback>[0]));
    deleteReports.mockImplementation(async () => { events.push("s3"); return s3Success; });
    deleteObjectsBatch.mockResolvedValue(s3Success);
    getFailedReportEntityIds.mockImplementation((inputs) => new Set(inputs.map((input: { entityId: string }) => input.entityId)));
    jest.mocked(createS3CleanupService).mockReturnValue({ deleteReports, deleteObjectsBatch, getFailedReportEntityIds,
      getRunArtifactInputs: (run: Parameters<ReturnType<typeof createS3CleanupService>["getRunArtifactInputs"]>[0]) => jest.requireActual<typeof import("./s3-cleanup")>("./s3-cleanup").createS3CleanupService().getRunArtifactInputs(run), getBucketForEntityType: (type: string) => ({job: "playwright-job-artifacts", k6_job: "k6-job-artifacts", test: "playwright-test-artifacts", k6_test: "k6-test-artifacts"}[type]) } as unknown as ReturnType<typeof createS3CleanupService>);
    jest.mocked(S3Client).mockImplementation(() => ({ send }) as unknown as S3Client);
  });

  afterEach(() => jest.restoreAllMocks());

  // Monitor result cleanup runs against real PostgreSQL in monitor-results-cleanup.db.spec.ts.

  it.each(["monitor", "job"])("fails closed when %s plan lookup fails", async entity => {
    jest.mocked(db.select).mockImplementationOnce(() => { throw new Error("DB unavailable"); });
    const strategy = entity === "monitor" ? new MonitorResultsCleanupStrategy(monitorConfig) : new JobRunsCleanupStrategy(jobConfig);
    const result = await strategy.execute();
    expect(result.success).toBe(false);
    expect(db.delete).not.toHaveBeenCalled();
    expect(deleteReports).not.toHaveBeenCalled();
  });

  function jobSelections(mode: "tenant" | "global" | "playground") {
    const report = { id: "report-1", entityType: mode === "playground" ? "k6_test" : "k6_job", entityId: "run-1", reportPath: "run-1/report", s3Url: null };
    const run = { id: "run-1", createdAt: oldCreatedAt, jobId: mode === "playground" ? null : "job-1", artifactPaths: null };
    if (mode === "global") selections = [[], [], [], [run], [report]]; // no organizations, plans, or organization at all
    else selections = [[{ organizationId: "org-1", subscriptionPlan: "plus" }], [{ plan: "plus", jobDataRetentionDays: 30 }],
      ...(mode === "playground" ? [[]] : []), [run], [report], []];
  }

  it.each(["tenant", "global", "playground"] as const)("retains %s run/report rows on S3 failure", async mode => {
    jobSelections(mode);
    deleteReports.mockResolvedValue({ ...s3Success, success: false, failedObjects: [{ key: "run-1/metrics.json", error: "Access denied" }] });
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result.success).toBe(false);
    expect(db.delete).not.toHaveBeenCalled();
  });

  it("does not fall back to global job-run cleanup when organizations exist but every one was skipped", async () => {
    // One organization whose plan row has an invalid window: skipped, and the global sweep must not run in its place.
    selections = [[{ organizationId: "org-1", subscriptionPlan: "plus" }], [{ plan: "plus", jobDataRetentionDays: 0 }], [{ id: "org-1" }], []];
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result.success).toBe(true);
    expect(result.details.multiTenant).toBe(true);
    const queries = predicates.map((p) => new PgDialect().sqlToQuery(p).sql.toLowerCase());
    expect(queries.some((q) => q.includes('"job_id" is not null'))).toBe(false);
    expect(deleteReports).not.toHaveBeenCalled();
  });

  it.each(["tenant", "global"] as const)("never selects in-flight runs (%s)", async mode => {
    jobSelections(mode);
    deleteReports.mockResolvedValue(s3Success);
    await new JobRunsCleanupStrategy(jobConfig).execute();
    const runQueries = predicates.map(p => new PgDialect().sqlToQuery(p)).filter(q => q.sql.includes('"created_at" <'));
    expect(runQueries.length).toBeGreaterThan(0);
    for (const q of runQueries) expect(q.sql).toMatch(/"status" in/);
  });

  it("retains the owning run when an alias-only storage cleanup fails", async () => {
    jobSelections("tenant");
    selections[3] = [{ id: "alias", entityId: "saved-test", entityType: "test", reportPath: "run-1/report", s3Url: null }];
    deleteReports.mockResolvedValue({ ...s3Success, success: false, failedObjects: [{ key: "run-1/report/index.html", error: "Denied" }] });
    getFailedReportEntityIds.mockReturnValue(new Set(["saved-test"]));
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result).toMatchObject({ success: false, recordsDeleted: 0 });
    expect(db.delete).not.toHaveBeenCalled();
  });

  it.each([true, false])("cleans persisted k6 run URLs without report metadata (S3 success: %s)", async success => {
    jobSelections("tenant");
    selections[2] = [{ id: "run-1", createdAt: oldCreatedAt, reportS3Url: "http://storage:9000/k6-job-artifacts/run-1/report/index.html", logsS3Url: "http://storage:9000/k6-job-artifacts/run-1/report/console.log" }];
    selections[3] = [];
    deleteReports.mockResolvedValue({ ...s3Success, success, failedObjects: success ? [] : [{ key: "run-1/metrics.json", error: "Denied" }] });
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(deleteReports).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ entityId: "run-1", entityType: "k6_job", reportPath: "run-1" })]));
    expect(result.success).toBe(success);
    if (!success) expect(db.delete).not.toHaveBeenCalled();
    else expect(db.delete).toHaveBeenCalledWith(runs);
  });

  it("refuses missing-metadata URL cleanup for a different execution", async () => {
    jobSelections("tenant");
    selections[2] = [{ id: "run-1", createdAt: oldCreatedAt, reportS3Url: "http://storage:9000/k6-job-artifacts/run-2/report/index.html" }];
    selections[3] = [];
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result.success).toBe(false);
    expect(deleteReports).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it.each(["not-a-url", "http://storage:9000/k6-job-artifacts/run-other/report/index.html"])("retains a corrupt run URL %s and still cleans healthy runs", async reportS3Url => {
    jobSelections("tenant");
    selections[2] = [
      { id: "run-bad", createdAt: oldCreatedAt, reportS3Url },
      { id: "run-good", createdAt: oldCreatedAt, reportS3Url: "http://storage:9000/k6-job-artifacts/run-good/report/index.html" },
    ];
    selections[3] = [];
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result).toMatchObject({ success: false, recordsDeleted: 1, details: { recordsProcessed: 2 } });
    expect(deleteReports).toHaveBeenCalledWith([expect.objectContaining({ entityId: "run-good" })]);
    const deleted = deleteWhere.mock.calls.map(([condition]) => new PgDialect().sqlToQuery(condition).params).flat();
    expect(deleted).toContain("run-good");
    expect(deleted).not.toContain("run-bad");
  });

  it("does not queue any URL for a run whose second pointer is invalid", async () => {
    jobSelections("tenant");
    selections[2] = [{ id: "run-1", createdAt: oldCreatedAt, reportS3Url: "http://storage:9000/k6-job-artifacts/run-1/report/index.html", logsS3Url: "broken" }];
    selections[3] = [];
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result.success).toBe(false);
    expect(deleteReports).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it("advances past corrupt run IDs in subsequent bounded batches", async () => {
    selections = [[{ organizationId: "org-1", subscriptionPlan: "plus" }], [{ plan: "plus", jobDataRetentionDays: 30 }],
      [{ id: "run-bad", createdAt: oldCreatedAt, reportS3Url: "broken" }], [],
      [{ id: "run-good", createdAt: oldCreatedAt, reportS3Url: "http://storage:9000/k6-job-artifacts/run-good/report/index.html" }], []];
    const result = await new JobRunsCleanupStrategy({ ...jobConfig, batchSize: 1, maxRecordsPerRun: 2 }).execute();
    expect(result).toMatchObject({ success: false, recordsDeleted: 1, details: { recordsProcessed: 2 } });
    expect(predicates.some(p => {
      const q = new PgDialect().sqlToQuery(p);
      return q.sql.includes(" > ") && q.params.includes("run-bad");
    })).toBe(true);
    expect(limits).toEqual([1, 1]);
    const cursorParams = predicates.map(p => new PgDialect().sqlToQuery(p).params).flat();
    expect(cursorParams).toContain(oldCreatedAt);
  });

  it("continues later job tenants after an S3 failure without exceeding the work limit", async () => {
    const report = { id: "report-1", entityType: "k6_job", entityId: "run-1", reportPath: "run-1/report", s3Url: null };
    selections = [[{ organizationId: "org-1", subscriptionPlan: "plus" }, { organizationId: "org-2", subscriptionPlan: "plus" }],
      [{ plan: "plus", jobDataRetentionDays: 30 }], [{ id: "run-1", createdAt: oldCreatedAt }], [report],
      [{ id: "run-2", createdAt: oldCreatedAt }], [{ ...report, id: "report-2", entityId: "run-2", reportPath: "run-2/report" }]];
    deleteReports.mockResolvedValueOnce({ ...s3Success, success: false, failedObjects: [{ key: "run-1/report", error: "Denied" }] })
      .mockResolvedValueOnce(s3Success);
    const result = await new JobRunsCleanupStrategy({ ...jobConfig, maxRecordsPerRun: 2 }).execute();
    expect(result).toMatchObject({ success: false, recordsDeleted: 1, details: { recordsProcessed: 2 } });
    const deleted = deleteWhere.mock.calls.map(([condition]) => new PgDialect().sqlToQuery(condition).params).flat();
    expect(deleted).toContain("run-2");
    expect(deleted).not.toContain("run-1");
    expect(limits).toEqual([2, 1]);
  });

  it("rotates job-run cleanup across organizations so later ones are not starved by earlier backlogs", async () => {
    const orgs = [{ organizationId: "org-1", subscriptionPlan: "plus" }, { organizationId: "org-2", subscriptionPlan: "plus" }];
    const plans = [{ plan: "plus", jobDataRetentionDays: 30 }];
    const stored = new Map<string, string | null>();
    const cursor = { get: jest.fn(async (key: string) => stored.get(key) ?? null), set: jest.fn(async (key: string, value: string | null) => { stored.set(key, value); }) };
    // Each predicate names its organization more than once (scope and billing re-check), so count distinct ones.
    const orgOrder = () => [...new Set(predicates.flatMap((p) => new PgDialect().sqlToQuery(p).params.filter((v) => v === "org-1" || v === "org-2")))];
    const strategy = new JobRunsCleanupStrategy({ ...jobConfig, maxRecordsPerRun: 1 });
    // Run 1: org-1's backlog uses the whole budget of one row; org-2 is not reached.
    selections = [orgs, plans, [{ id: "run-1", createdAt: oldCreatedAt }], []];
    await strategy.execute(false, { cursor });
    expect(orgOrder()).toEqual(["org-1"]);
    expect(stored.get("cleanup:job_runs:org-cursor")).toBe("org-1");
    // Run 2 starts after the cursor, so org-2 goes first.
    predicates = [];
    selections = [orgs, plans, [{ id: "run-2", createdAt: oldCreatedAt }], []];
    await strategy.execute(false, { cursor });
    expect(orgOrder()).toEqual(["org-2"]);
    expect(stored.get("cleanup:job_runs:org-cursor")).toBe("org-2");
  });

  it("lets a single organization use the whole job-run budget, but caps one that has another waiting", async () => {
    const plans = [{ plan: "plus", jobDataRetentionDays: 30 }];
    const one = [{ organizationId: "org-1", subscriptionPlan: "plus" }];
    selections = [one, plans, [], []];
    await new JobRunsCleanupStrategy({ ...jobConfig, batchSize: 10000, maxRecordsPerRun: 10000 }).execute();
    expect(limits[0]).toBe(10000);
    limits.length = 0;
    selections = [[...one, { organizationId: "org-2", subscriptionPlan: "plus" }], plans, [], [], [], []];
    await new JobRunsCleanupStrategy({ ...jobConfig, batchSize: 10000, maxRecordsPerRun: 10000 }).execute();
    expect(limits[0]).toBe(2000);
    expect(limits[1]).toBe(10000);
  });

  it("cleans healthy job rows and metadata in a partially failed S3 batch", async () => {
    jobSelections("tenant");
    selections[2] = [{ id: "run-1", createdAt: oldCreatedAt }, { id: "run-2", createdAt: oldCreatedAt }];
    selections[3] = [
      { id: "report-1", entityId: "run-1", entityType: "k6_job", reportPath: "run-1/report" },
      { id: "report-2", entityId: "run-2", entityType: "k6_job", reportPath: "run-2/report" },
    ];
    deleteReports.mockResolvedValue({ ...s3Success, success: false, failedObjects: [{ key: "run-1/metrics.json", error: "Denied" }] });
    getFailedReportEntityIds.mockReturnValue(new Set(["run-1"]));
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    expect(result).toMatchObject({ success: false, recordsDeleted: 1 });
    const deleted = deleteWhere.mock.calls.map(([condition]) => new PgDialect().sqlToQuery(condition).params).flat();
    expect(deleted).toContain("run-2");
    expect(deleted).toContain("report-2");
    expect(deleted).not.toContain("run-1");
    expect(deleted).not.toContain("report-1");
  });

  it("processes additional job batches up to the exact safety limit", async () => {
    selections = [[{ organizationId: "org-1", subscriptionPlan: "plus" }], [{ plan: "plus", jobDataRetentionDays: 30 }],
      [{ id: "run-1", createdAt: oldCreatedAt }, { id: "run-2", createdAt: oldCreatedAt }], [], [{ id: "run-3", createdAt: oldCreatedAt }], []];
    const result = await new JobRunsCleanupStrategy({ ...jobConfig, batchSize: 2, maxRecordsPerRun: 3 }).execute();
    expect(result.recordsDeleted).toBe(3);
    expect(limits).toEqual([2, 1]);
    expect(db.transaction).toHaveBeenCalledTimes(2);
  });

  it("reports job database transaction failures", async () => {
    jobSelections("tenant");
    jest.mocked(db.transaction).mockRejectedValueOnce(new Error("Transaction failed"));
    const strategy = new JobRunsCleanupStrategy(jobConfig);
    const result = await strategy.execute();
    expect(result.success).toBe(false);
    expect(result.recordsDeleted).toBe(0);
    expect(result.errors).toContain("Transaction failed");
  });

  it("deletes k6 job reports and runs only after S3 succeeds", async () => {
    jobSelections("tenant");
    const result = await new JobRunsCleanupStrategy(jobConfig).execute();
    // Service links to the runs' k6 results go in the same transaction, before the runs.
    expect(events).toEqual(["s3", "delete-reports", "delete-links", "delete-runs"]);
    expect(result).toMatchObject({ success: true, recordsDeleted: 1, s3ObjectsDeleted: 1 });
  });

  it("deletes exact expired playground keys without directory expansion", async () => {
    const old = new Date(Date.now() - 48 * 3600000);
    send.mockImplementation(async command => {
      if (command instanceof HeadBucketCommand) return {};
      if (command instanceof ListObjectsV2Command) return { Contents: [
        { Key: "run-1/metrics.json", LastModified: old },
        { Key: "run-1/report/index.html", LastModified: new Date() },
      ] };
      throw new Error("Unexpected operation");
    });
    const result = await new PlaygroundArtifactsCleanupStrategy({ entityType: "playground_artifacts", enabled: true, cronSchedule: "0 5 * * *", customConfig: { maxAgeHours: 24 } }).execute();
    expect(deleteObjectsBatch).toHaveBeenCalledWith("playwright-test-artifacts", ["run-1/metrics.json"]);
    expect(deleteObjectsBatch).toHaveBeenCalledWith("k6-test-artifacts", ["run-1/metrics.json"]);
    expect(deleteReports).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  it("counts both artifact buckets and every listing page", async () => {
    const old = new Date(Date.now() - 48 * 3600000);
    send.mockImplementation(async command => {
      if (!(command instanceof ListObjectsV2Command)) throw new Error("Unexpected operation");
      if (command.input.Bucket === "playwright-test-artifacts" && !command.input.ContinuationToken) {
        return { Contents: [{ Key: "old", LastModified: old }], NextContinuationToken: "page-2" };
      }
      return { Contents: [{ Key: "new", LastModified: new Date() }] };
    });
    const strategy = new PlaygroundArtifactsCleanupStrategy({ entityType: "playground_artifacts", enabled: true, cronSchedule: "0 5 * * *", customConfig: { maxAgeHours: 24 } });
    await expect(strategy.getStats()).resolves.toEqual({ totalRecords: 3, oldRecords: 1 });
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("counts K6 artifacts even if the Playwright bucket does not exist", async () => {
    send.mockImplementation(async command => {
      if (command.input.Bucket === "playwright-test-artifacts") throw Object.assign(new Error("missing"), { name: "NoSuchBucket" });
      return { Contents: [{ Key: "k6", LastModified: new Date() }] };
    });
    const strategy = new PlaygroundArtifactsCleanupStrategy({ entityType: "playground_artifacts", enabled: true, cronSchedule: "0 5 * * *", customConfig: { maxAgeHours: 24 } });
    await expect(strategy.getStats()).resolves.toEqual({ totalRecords: 1, oldRecords: 0 });
  });

  it("reports bucket access errors as failures", async () => {
    send.mockRejectedValue(new Error("Access denied"));
    const result = await new PlaygroundArtifactsCleanupStrategy({ entityType: "playground_artifacts", enabled: true, cronSchedule: "0 5 * * *", customConfig: { maxAgeHours: 24 } }).execute();
    expect(result.success).toBe(false);
    expect(result.errors).not.toHaveLength(0);
  });

  it("throws failed cleanup results to activate BullMQ retries and releases the lock", async () => {
    const redis = { set: jest.fn().mockResolvedValue("OK"), eval: jest.fn().mockResolvedValue(1) };
    const service = new DataLifecycleService([monitorConfig]);
    await service.initialize(redis as unknown as Redis);
    const processor = jest.mocked(Worker).mock.calls[0][1];
    if (typeof processor !== "function") throw new Error("Missing queue processor");
    const execute = jest.spyOn(MonitorResultsCleanupStrategy.prototype, "execute").mockResolvedValue({
      success: false, entityType: "monitor_results", recordsDeleted: 0, duration: 1,
      errors: ["S3 cleanup denied"], details: {},
    });
    const job = { data: { entityType: "monitor_results", dryRun: false } } as Parameters<typeof processor>[0];
    await expect(processor(job)).rejects.toThrow("S3 cleanup denied");
    expect(execute).toHaveBeenCalledWith(false, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    // Compare-and-delete release of this run's own token.
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('"del"'), 1, "cleanup:monitor_results:lock", redis.set.mock.calls[0][1]);
    expect(jest.mocked(Queue).mock.calls[0][1]).toMatchObject({ defaultJobOptions: { attempts: 2 } });
  });
});
