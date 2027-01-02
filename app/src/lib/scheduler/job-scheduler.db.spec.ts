/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/execution/execution-policy", () => ({
  ...jest.requireActual("@/lib/execution/execution-policy"),
  getExecutionPolicy: jest.fn().mockResolvedValue({ tier: "paid", priority: 0, runningCapacity: 5, queuedCapacity: 50 }),
}));
jest.mock("@/lib/services/polar-usage.service", () => ({
  polarUsageService: { shouldBlockUsage: jest.fn().mockResolvedValue({ blocked: false }) },
}));
jest.mock("@/lib/queue", () => ({
  addJobToQueue: jest.fn(),
  addK6JobToQueue: jest.fn(),
  assertExecutionQueueReady: jest.fn().mockResolvedValue(undefined),
  queueLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("@/lib/job-execution-utils", () => ({
  prepareJobTestScripts: jest.fn().mockResolvedValue({
    testScripts: [{ id: "test-1", script: "code", title: "t" }],
    variableResolution: { variables: {}, secrets: {}, files: {} },
  }),
}));
jest.mock("@/lib/location-registry", () => ({
  resolveProjectK6Location: jest.fn(),
  assertProjectSupportsBrowser: jest.fn().mockResolvedValue(undefined),
  LocationWorkloadUnavailableError: class extends Error {},
}));
jest.mock("@/lib/job-scheduler", () => ({ deleteScheduledJob: jest.fn() }));

import { addJobToQueue, addK6JobToQueue } from "@/lib/queue";
import { prepareJobTestScripts } from "@/lib/job-execution-utils";
import { assertProjectSupportsBrowser, LocationWorkloadUnavailableError, resolveProjectK6Location } from "@/lib/location-registry";
import { processScheduledJob } from "./job-scheduler";

const execFileAsync = promisify(execFile);
const name = `job_scheduler_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let jobId: string;
let projectId: string;
let organizationId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  jest.clearAllMocks();
  (addJobToQueue as jest.Mock).mockResolvedValue({ status: "queued", position: 1 });
  await client`TRUNCATE jobs, organization CASCADE`;
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  const [job] = await mockDatabase
    .insert(schema.jobs)
    .values({ organizationId: organization.id, projectId: project.id, name: "J", jobType: "playwright", cronSchedule: "*/5 * * * *" } as never)
    .returning();
  jobId = job.id;
  projectId = project.id;
  organizationId = organization.id;
});

const tick = (id: string, attemptsMade = 0) =>
  ({ id, attemptsMade, data: { jobId, projectId, organizationId } }) as Parameters<typeof processScheduledJob>[0];
const statusOf = async () => (await mockDatabase.select({ status: schema.jobs.status }).from(schema.jobs).where(eq(schema.jobs.id, jobId)))[0].status;
const runsOf = () => mockDatabase.select().from(schema.runs).where(eq(schema.runs.jobId, jobId));
const finishAll = () => mockDatabase.update(schema.runs).set({ status: "passed" } as never).where(eq(schema.runs.jobId, jobId));

describe("scheduled tick idempotency (real runs table)", () => {
  it("a redelivered tick creates no second run, even after the first run finished", async () => {
    await processScheduledJob(tick("repeat:h:1000"));
    expect(await runsOf()).toHaveLength(1);
    expect((await runsOf())[0].metadata).toMatchObject({ scheduleTickKey: "repeat:h:1000:0" });
    await finishAll(); // the active-run check no longer sees it
    await expect(processScheduledJob(tick("repeat:h:1000"))).resolves.toEqual({ success: true });
    expect(await runsOf()).toHaveLength(1);
    expect(addJobToQueue).toHaveBeenCalledTimes(1);
  });

  it("a retry with a higher attemptsMade still creates a run", async () => {
    await processScheduledJob(tick("repeat:h:2000"));
    await finishAll();
    await processScheduledJob(tick("repeat:h:2000", 1));
    const runs = await runsOf();
    expect(runs).toHaveLength(2);
    expect(runs.map((r) => (r.metadata as { scheduleTickKey: string }).scheduleTickKey).sort()).toEqual(["repeat:h:2000:0", "repeat:h:2000:1"]);
  });

  it("the next cron tick is a different tick and creates its own run", async () => {
    await processScheduledJob(tick("repeat:h:3000"));
    await finishAll();
    await processScheduledJob(tick("repeat:h:4000"));
    expect(await runsOf()).toHaveLength(2);
  });

  it("two processors of the same tick running at once create exactly one run", async () => {
    await Promise.all(Array.from({ length: 4 }, () => processScheduledJob(tick("repeat:h:5000"))));
    expect(await runsOf()).toHaveLength(1);
    expect(addJobToQueue).toHaveBeenCalledTimes(1);
  });

  it("the 24h-bounded tick lookup is served by an index on job_id, not a sequential scan", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      jobId, projectId, status: "passed", trigger: "schedule",
      createdAt: new Date(Date.now() - i * 60_000),
      metadata: { scheduleTickKey: `repeat:h:${i}:0` },
    }));
    await mockDatabase.insert(schema.runs).values(rows as never);
    await client`ANALYZE runs`;
    const plan = await client.unsafe(
      `EXPLAIN (FORMAT TEXT) SELECT id FROM runs WHERE job_id = $1 AND created_at >= now() - interval '24 hours' AND metadata->>'scheduleTickKey' = $2 LIMIT 1`,
      [jobId, "repeat:h:100:0"],
    );
    const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
    console.info(`tick lookup plan:\n${text}`);
    expect(text).toMatch(/Index|Bitmap/);
    expect(text).not.toMatch(/Seq Scan on runs/);
  });

  it("a k6 tick carries the tick key and a redelivery of it creates no second run", async () => {
    await mockDatabase.update(schema.jobs).set({ jobType: "k6" } as never).where(eq(schema.jobs.id, jobId));
    (resolveProjectK6Location as jest.Mock).mockResolvedValue("global");
    (addK6JobToQueue as jest.Mock).mockResolvedValue({ status: "queued", position: 1 });
    (prepareJobTestScripts as jest.Mock).mockResolvedValue({
      testScripts: [{ id: "test-1", type: "performance", title: "t", script: "import http from 'k6/http';\nexport default function () { http.get('https://example.com'); }" }],
      variableResolution: { variables: {}, secrets: {}, files: {} },
    });
    await processScheduledJob(tick("repeat:k6:1000"));
    const first = await runsOf();
    expect(first).toHaveLength(1);
    expect(first[0].metadata).toMatchObject({ jobType: "k6", scheduleTickKey: "repeat:k6:1000:0" });
    await finishAll();
    await processScheduledJob(tick("repeat:k6:1000"));
    expect(await runsOf()).toHaveLength(1);
    expect(addK6JobToQueue).toHaveBeenCalledTimes(1);
  });
});

describe("a run that fails before it reaches a worker owes its job alert", () => {
  const script = "import http from 'k6/http';\nexport default function () { http.get('https://example.com'); }";
  const prepared = (testScripts: unknown[]) => () =>
    (prepareJobTestScripts as jest.Mock).mockResolvedValueOnce({ testScripts, variableResolution: { variables: {}, secrets: {}, files: {} } });
  const useK6 = async () => {
    await mockDatabase.update(schema.jobs).set({ jobType: "k6" } as never).where(eq(schema.jobs.id, jobId));
    (resolveProjectK6Location as jest.Mock).mockResolvedValue("global");
  };
  const perf = { id: "test-1", type: "performance", title: "t", script };

  it.each<[string, boolean, () => void]>([
    ["no location can run it", false, () => (assertProjectSupportsBrowser as jest.Mock).mockRejectedValueOnce(new (LocationWorkloadUnavailableError as never as new (m: string) => Error)("none"))],
    ["its scripts cannot be prepared", false, () => (prepareJobTestScripts as jest.Mock).mockRejectedValueOnce(new Error("boom"))],
    ["it cannot be enqueued", false, () => (addJobToQueue as jest.Mock).mockRejectedValueOnce(new Error("boom"))],
    ["a k6 job has no script", true, prepared([])],
    ["a k6 job has another kind of test", true, prepared([{ ...perf, type: "api" }])],
    ["a k6 job has two tests", true, prepared([perf, perf])],
    ["a k6 job cannot be enqueued", true, () => { prepared([perf])(); (addK6JobToQueue as jest.Mock).mockRejectedValueOnce(new Error("boom")); }],
  ])("when %s", async (_name, k6, arrange) => {
    if (k6) await useK6();
    await mockDatabase.update(schema.jobs).set({ status: "passed" }).where(eq(schema.jobs.id, jobId));
    arrange();
    await processScheduledJob(tick("repeat:h:1"));
    const [run] = await runsOf();
    expect(run.status).toBe("failed");
    // The jobs list shows the job's own status: a passed job must not stay green.
    expect(await statusOf()).toBe("failed");
    // The run keeps its own metadata next to the alert, which is due at once.
    expect(run.metadata).toMatchObject({
      scheduleTickKey: "repeat:h:1:0",
      pendingJobAlert: { finalStatus: "failed", durationSeconds: 0, totalTests: 1, passedTests: 0, withReason: true, dueAt: expect.any(Number) },
    });
    expect((run.metadata as { pendingJobAlert: { dueAt: number } }).pendingJobAlert.dueAt).toBeLessThanOrEqual(Date.now() / 1000);
  });

  it("owes nothing when the plan's allowance is used up, or when the user cancelled the run", async () => {
    const { ExecutionWorkloadError } = jest.requireActual("@/lib/execution/execution-policy");
    await mockDatabase.insert(schema.runs).values({ jobId, projectId: (await mockDatabase.query.jobs.findFirst({ where: eq(schema.jobs.id, jobId) }))!.projectId, status: "passed", createdAt: new Date(Date.now() - 60_000), completedAt: new Date(Date.now() - 30_000), metadata: { scheduleTickKey: "earlier" } });
    (addJobToQueue as jest.Mock).mockRejectedValueOnce(new ExecutionWorkloadError("Trial browser execution quota exhausted", 402));
    await processScheduledJob(tick("repeat:h:4"));
    // Nothing ran: the run is blocked and the job keeps its last result.
    expect(await statusOf()).toBe("passed");
    (addJobToQueue as jest.Mock).mockImplementationOnce(async ({ runId }: { runId: string }) => {
      await mockDatabase.update(schema.runs).set({ errorDetails: "Cancellation requested by user" }).where(eq(schema.runs.id, runId));
      throw new Error("boom");
    });
    await processScheduledJob(tick("repeat:h:5"));
    // The policy can also lapse while the queue is being reserved; that refusal arrives wrapped.
    const { ExecutionQueueError } = jest.requireActual("@/lib/execution-errors");
    (addJobToQueue as jest.Mock).mockRejectedValueOnce(new ExecutionQueueError("capacity_unavailable", "x", Object.assign(new Error("x"), { cause: new ExecutionWorkloadError("used up", 402) })));
    await processScheduledJob(tick("repeat:h:6"));
    const runs = await runsOf();
    expect(Object.fromEntries(runs.map((r) => [(r.metadata as { scheduleTickKey: string }).scheduleTickKey, r.status])))
      .toEqual({ earlier: "passed", "repeat:h:4:0": "blocked", "repeat:h:5:0": "failed", "repeat:h:6:0": "blocked" });
    for (const run of runs) expect(run.metadata).not.toHaveProperty("pendingJobAlert");
  });

  it("alerts for an unexpected error only once BullMQ has no attempt left", async () => {
    const failing = (attemptsMade: number) => {
      const real = mockDatabase.update.bind(mockDatabase);
      let jobUpdates = 0;
      // The second job update follows the run insert, so the tick throws with its run already recorded.
      const update = jest.spyOn(mockDatabase, "update").mockImplementation(((table: never) => {
        if (table === (schema.jobs as never) && ++jobUpdates === 2) throw new Error("database blip");
        return real(table);
      }) as never);
      return processScheduledJob({ ...tick("repeat:h:2", attemptsMade), opts: { attempts: 3 } } as never).finally(() => update.mockRestore());
    };
    await expect(failing(0)).rejects.toThrow("database blip");
    await expect(failing(2)).rejects.toThrow("database blip");
    const owed = Object.fromEntries((await runsOf()).map((r) => {
      const m = r.metadata as { scheduleTickKey: string; pendingJobAlert?: { finalStatus: string } };
      return [m.scheduleTickKey, [r.status, m.pendingJobAlert?.finalStatus]];
    }));
    expect(owed).toEqual({ "repeat:h:2:0": ["error", undefined], "repeat:h:2:2": ["error", "error"] });
  });

  it("owes nothing for a queued run, and uses the worker's key", async () => {
    await processScheduledJob(tick("repeat:h:3"));
    expect((await runsOf())[0].metadata).not.toHaveProperty("pendingJobAlert");
    const worker = readFileSync(path.resolve(__dirname, "../../../../worker/src/execution/services/pending-job-alert.ts"), "utf8");
    expect(worker).toContain("PENDING_JOB_ALERT_KEY = 'pendingJobAlert'");
  });
});
