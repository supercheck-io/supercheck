/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `mr_group_uidx_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const migration = readFileSync(join(__dirname, "0106_monitor_results_group_location_unique.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  await client.unsafe(
    `CREATE TABLE monitor_results (id text PRIMARY KEY, monitor_id text, location text, execution_group_id text, checked_at timestamptz, details jsonb)`,
  );
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const run = async () => {
  for (const statement of migration.split("--> statement-breakpoint")) await client.unsafe(statement);
};

it("is a no-transaction, idempotent concurrent build", () => {
  expect(migration).toMatch(/^-- supercheck:no-transaction$/m);
  expect(migration).toMatch(/CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "monitor_results_group_location_uidx"/);
});

it("deletes duplicates keeping the earliest, spares synthetic and ungrouped rows, then rejects a new duplicate", async () => {
  await client.unsafe(`INSERT INTO monitor_results VALUES
    ('a1','m','eu','g1','2026-01-01T00:00:02Z', NULL),
    ('a2','m','eu','g1','2026-01-01T00:00:01Z', NULL),
    ('a3','m','eu','g1','2026-01-01T00:00:03Z', NULL),
    ('b1','m','us','g1','2026-01-01T00:00:01Z', NULL),
    ('s1','m','eu','g2','2026-01-01T00:00:01Z', '{"synthetic": true}'),
    ('s2','m','eu','g2','2026-01-01T00:00:02Z', '{"synthetic": true}'),
    ('r1','m','eu','g2','2026-01-01T00:00:03Z', '{"errorMessage":"x"}'),
    ('n1','m','eu',NULL,'2026-01-01T00:00:01Z', NULL),
    ('n2','m','eu',NULL,'2026-01-01T00:00:02Z', NULL)`);
  await run();
  const ids = (await client`SELECT id FROM monitor_results ORDER BY id`).map((row) => row.id);
  expect(ids).toEqual(["a2", "b1", "n1", "n2", "r1", "s1", "s2"]);
  await expect(client.unsafe(`INSERT INTO monitor_results VALUES ('x','m','eu','g1', now(), NULL)`)).rejects.toThrow(/monitor_results_group_location_uidx/);
  // A late real result beside the synthetic row is fine; a second real one is not.
  await client.unsafe(`INSERT INTO monitor_results VALUES ('ok','m','us','g2', now(), NULL)`);
  await run(); // idempotent
});
