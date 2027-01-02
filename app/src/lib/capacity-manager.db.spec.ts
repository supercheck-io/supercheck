/** @jest-environment node */
// Needs TEST_DATABASE_URL and TEST_REDIS_URL. Real Postgres and Redis: waiting runs at the limits of an organization.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import Redis from "ioredis";
import postgres from "postgres";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
let mockLimits: () => { runningCapacity: number; queuedCapacity: number };
jest.mock("./middleware/plan-enforcement", () => ({ checkCapacityLimits: async () => mockLimits() }));
jest.mock("./execution/execution-policy", () => ({
  getExecutionPolicy: jest.fn(async () => ({ tier: "paid", priority: 0 })),
  assertExecutionWorkload: jest.fn(),
  ExecutionWorkloadError: class extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
}));
const mockAdd = jest.fn();
jest.mock("./queue", () => ({ getQueues: async () => ({ playwrightQueues: { global: { add: mockAdd } }, k6Queues: {} }) }));

import { CapacityManager, setCapacityLogger } from "./capacity-manager";
import { assertExecutionWorkload, ExecutionWorkloadError } from "./execution/execution-policy";

const suite = process.env.TEST_REDIS_URL ? describe : describe.skip;
suite("waiting runs (real Postgres and Redis)", () => {
  const name = `capacity_${randomUUID().replaceAll("-", "")}`;
  let maintenance: ReturnType<typeof postgres>;
  let client: ReturnType<typeof postgres>;
  let redis: Redis;
  let org: string;
  let projectId: string;

  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
    maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    await maintenance.unsafe(`CREATE DATABASE "${name}"`);
    const target = new URL(process.env.TEST_DATABASE_URL);
    target.pathname = `/${name}`;
    const appRoot = path.resolve(__dirname, "../..");
    await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
      cwd: appRoot,
      env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
      timeout: 90000,
    });
    client = postgres(target.toString(), { max: 5, onnotice: () => {} });
    mockDatabase = drizzle(client, { schema });
    redis = new Redis(process.env.TEST_REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 0 });
    await redis.connect();
    setCapacityLogger({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() });
  }, 100000);

  afterAll(async () => {
    await redis?.quit();
    await client?.end({ timeout: 5 });
    await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockAdd.mockResolvedValue({});
    mockLimits = () => ({ runningCapacity: 1, queuedCapacity: 10 });
    const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
    org = organization.id;
    [{ id: projectId }] = await mockDatabase.insert(schema.projects).values({ organizationId: org, name: "P" }).returning();
  });
  afterEach(async () => {
    await redis.del(`capacity:running:${org}`, `capacity:queued:${org}`);
    await redis.srem("capacity:queued-orgs", org);
  });

  /** A job that passed last time and has a new run waiting for a free slot. */
  async function seedWaiting(type: "playwright" | "k6" = "playwright") {
    const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: org, projectId, name: randomUUID(), status: "passed" }).returning();
    const runId = randomUUID();
    await mockDatabase.insert(schema.runs).values({ id: runId, jobId: job.id, projectId, status: "queued", trigger: "manual" });
    await new CapacityManager(redis).addToQueue(org, {
      type, jobId: runId, runId, organizationId: org, projectId, queuedAt: Date.now() - 10 * 60_000, taskData: { location: "removed" },
    });
    return { jobId: job.id, runId };
  }

  it.each([
    ["it may no longer run", () => void jest.mocked(assertExecutionWorkload).mockRejectedValueOnce(new ExecutionWorkloadError("expired", 402)), "playwright"],
    ["the plan of its organization ended", () => void (mockLimits = () => { throw new ExecutionWorkloadError("ended", 402); }), "playwright"],
    ["its stored data is lost", (runId: string) => redis.del(`capacity:job:${runId}`), "playwright"],
    ["the queue refuses it", () => void mockAdd.mockRejectedValueOnce(new Error("redis down")), "playwright"],
    ["its location was removed", () => undefined, "k6"],
  ] as const)("shows the job as failed, not as its earlier result, when a waiting run fails because %s", async (_name, arrange, type) => {
    const { jobId, runId } = await seedWaiting(type);
    await arrange(runId);
    await new CapacityManager(redis).processQueuedJobs();
    const [run] = await mockDatabase.select().from(schema.runs).where(eq(schema.runs.id, runId));
    expect(run.status).toBe("failed");
    const [job] = await mockDatabase.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
    expect(job.status).toBe("failed");
    // and the slot and the place in the queue are free again
    expect(await redis.get(`capacity:running:${org}`)).toBeNull();
    expect(await redis.zcard(`capacity:queued:${org}`)).toBe(0);
  });

  it("admits exactly the limits when many runs start at once on two replicas, then starts each waiting run once", async () => {
    mockLimits = () => ({ runningCapacity: 3, queuedCapacity: 4 });
    const [a, b] = [new CapacityManager(redis), new CapacityManager(redis)];
    const ids = Array.from({ length: 12 }, () => randomUUID());
    const outcomes = await Promise.all(ids.map((id, i) => (i % 2 ? a : b).reserveSlot(org, id, Date.now() + i)));
    expect([1, 2, 0].map((kind) => outcomes.filter((outcome) => outcome === kind).length)).toEqual([3, 4, 5]);

    const waiting = ids.filter((_, i) => outcomes[i] === 2);
    for (const [i, id] of waiting.entries())
      await a.addToQueue(org, { type: "playwright", jobId: id, runId: id, organizationId: org, projectId, queuedAt: 1000 + i, taskData: {} });
    const running = ids.filter((_, i) => outcomes[i] === 1);
    const pass = () => Promise.all([a["processOrganizationQueue"](org), b["processOrganizationQueue"](org)]);
    await pass();
    expect(mockAdd).not.toHaveBeenCalled();

    // Each slot is given back twice, as two replicas that both hear the end of the run do.
    await Promise.all(running.slice(0, 2).flatMap((id) => [a.releaseRunningSlot(org, id), b.releaseRunningSlot(org, id)]));
    await pass();
    expect(mockAdd.mock.calls.map(([id]) => id).sort()).toEqual(waiting.slice(0, 2).sort());
    expect(await redis.get(`capacity:running:${org}`)).toBe("3");
    expect(await redis.zcard(`capacity:queued:${org}`)).toBe(2);
    await redis.del(...ids.flatMap((id) => [`capacity:job:${id}`, `capacity:org:${id}`, `capacity:released:${id}`, `capacity:reserved:${id}`]));
  });
});
