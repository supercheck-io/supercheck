/** @jest-environment node */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
import { loadTestFlakyStats } from "./test-flaky-rate";

const databaseName = `flaky_rate_${randomUUID().replaceAll("-", "")}`;
const P1 = randomUUID();
const P2 = randomUUID();
const LIVE_JOB = randomUUID();
const DELETING_JOB = randomUUID();
const A = randomUUID();
const B = randomUUID();
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const run = (projectId: string, metadata: unknown, daysAgo = 1, jobId: string | null = null) =>
  client`INSERT INTO runs (id, job_id, project_id, metadata, created_at)
    VALUES (${randomUUID()}, ${jobId}, ${projectId}, ${JSON.stringify(metadata)}::jsonb, now() - make_interval(days => ${daysAgo}))`;
const entry = (flaky: boolean) => ({ retries: flaky ? 1 : 0, flaky });

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  mockDatabase = drizzle(client);
  await client.unsafe(`CREATE TABLE jobs (id uuid PRIMARY KEY, deleting_at timestamptz);
    CREATE TABLE runs (id uuid PRIMARY KEY, job_id uuid, project_id uuid, metadata jsonb, created_at timestamptz)`);

  await run(P1, { testRetries: { [A]: entry(true), [B]: entry(false) } });
  await run(P1, { testRetries: { [A]: entry(false) } });
  await run(P1, { testRetries: { [A]: entry(true) } }, 29);
  await run(P1, { testRetries: { [A]: entry(true) } }, 31); // outside the window
  await run(P1, { testStatuses: { [A]: "passed" } }); // recorded before retries existed
  await run(P1, { testRetries: "oops" }); // not an object
  await run(P1, { testRetries: [1] }); // not an object
  await client`INSERT INTO jobs VALUES (${LIVE_JOB}, NULL), (${DELETING_JOB}, now())`;
  await run(P1, { testRetries: { [A]: entry(true) } }, 1, LIVE_JOB);
  await run(P1, { testRetries: { [A]: entry(true) } }, 1, DELETING_JOB); // job being deleted
  await run(P2, { testRetries: { [A]: entry(true) } }); // other project
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

describe("loadTestFlakyStats against Postgres", () => {
  it("counts runs and flaky runs per test inside the window, ignoring malformed and missing data", async () => {
    const stats = await loadTestFlakyStats(P1, [A, B]);
    expect(stats.get(A)).toEqual({ runs: 4, flakyRuns: 3 });
    expect(stats.get(B)).toEqual({ runs: 1, flakyRuns: 0 });
  });

  it("is scoped to the project", async () => {
    expect((await loadTestFlakyStats(P2, [A, B])).get(A)).toEqual({ runs: 1, flakyRuns: 1 });
    expect((await loadTestFlakyStats(P2, [A, B])).has(B)).toBe(false);
  });

  it("only returns the requested tests", async () => {
    const stats = await loadTestFlakyStats(P1, [B]);
    expect([...stats.keys()]).toEqual([B]);
  });
});
