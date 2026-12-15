/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `mr_group_uidx_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const migration = readFileSync(
  join(__dirname, "0106_monitor_results_group_location_unique.sql"),
  "utf8",
);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL)
    throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  await client.unsafe(
    `CREATE TABLE monitor_results (id text PRIMARY KEY, monitor_id text, location text, execution_group_id text, checked_at timestamptz, details jsonb)`,
  );
  await client.unsafe(
    `CREATE TABLE monitor_cycles (id text PRIMARY KEY, status text, notified_at timestamptz)`,
  );
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(
      `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
    );
    await maintenance.end({ timeout: 5 });
  }
});

const run = async () => {
  for (const statement of migration.split("--> statement-breakpoint"))
    await client.unsafe(statement);
};

it("is a no-transaction, idempotent concurrent build", () => {
  expect(migration).toMatch(/^-- supercheck:no-transaction$/m);
  expect(migration).toMatch(
    /CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "monitor_results_group_location_uidx"/,
  );
});

it("deletes duplicates keeping the newest, spares synthetic, worker-failure, ungrouped and closed-unnotified rows, then rejects a new duplicate", async () => {
  await client.unsafe(`INSERT INTO monitor_results VALUES
    ('a1','m','eu','g1','2026-01-01T00:00:02Z', NULL),
    ('a2','m','eu','g1','2026-01-01T00:00:01Z', NULL),
    ('a3','m','eu','g1','2026-01-01T00:00:03Z', NULL),
    ('b1','m','us','g1','2026-01-01T00:00:01Z', NULL),
    ('s1','m','eu','g2','2026-01-01T00:00:01Z', '{"synthetic": true}'),
    ('s2','m','eu','g2','2026-01-01T00:00:02Z', '{"synthetic": true}'),
    ('r1','m','eu','g2','2026-01-01T00:00:03Z', '{"errorMessage":"x"}'),
    ('n1','m','eu',NULL,'2026-01-01T00:00:01Z', NULL),
    ('n2','m','eu',NULL,'2026-01-01T00:00:02Z', NULL),
    ('f1','m','eu','g3','2026-01-01T00:00:01Z', '{"workerFailure": true}'),
    ('f2','m','eu','g3','2026-01-01T00:00:02Z', '{"workerFailure": true}'),
    ('c1','m','eu','gc','2026-01-01T00:00:01Z', NULL),
    ('c2','m','eu','gc','2026-01-01T00:00:02Z', NULL),
    ('d1','m','eu','gd','2026-01-01T00:00:01Z', NULL),
    ('d2','m','eu','gd','2026-01-01T00:00:02Z', NULL),
    ('e1','m','eu','ge','2026-01-01T00:00:01Z', NULL),
    ('e2','m','eu','ge','2026-01-01T00:00:02Z', NULL)`);
  // A closed cycle still waiting for its alert keeps every row (the alert reads what the closure observed); a notified or open one is deduped.
  await client.unsafe(
    `INSERT INTO monitor_cycles VALUES ('gc','closed',NULL), ('gd','closed',now()), ('ge','open',NULL)`,
  );
  // The closed-unnotified group keeps its duplicates, so the build fails this time (the runner retries on the next deploy).
  await expect(run()).rejects.toThrow(/monitor_results_group_location_uidx/);
  const ids = async () =>
    (await client`SELECT id FROM monitor_results ORDER BY id`).map(
      (row) => row.id,
    );
  expect(await ids()).toEqual([
    "a3",
    "b1",
    "c1",
    "c2",
    "d2",
    "e2",
    "f1",
    "f2",
    "n1",
    "n2",
    "r1",
    "s1",
    "s2",
  ]);
  await client.unsafe(
    `UPDATE monitor_cycles SET notified_at = now() WHERE id = 'gc'`,
  );
  await run();
  expect(await ids()).toEqual([
    "a3",
    "b1",
    "c2",
    "d2",
    "e2",
    "f1",
    "f2",
    "n1",
    "n2",
    "r1",
    "s1",
    "s2",
  ]);
  await expect(
    client.unsafe(
      `INSERT INTO monitor_results VALUES ('x','m','eu','g1', now(), NULL)`,
    ),
  ).rejects.toThrow(/monitor_results_group_location_uidx/);
  // A late real result beside the synthetic row is fine; a second real one is not.
  await client.unsafe(
    `INSERT INTO monitor_results VALUES ('ok','m','us','g2', now(), NULL)`,
  );
  // A real row beside a worker-failure error row is stored; a second real one is not.
  await client.unsafe(
    `INSERT INTO monitor_results VALUES ('real','m','eu','g3', now(), NULL)`,
  );
  await expect(
    client.unsafe(
      `INSERT INTO monitor_results VALUES ('real2','m','eu','g3', now(), NULL)`,
    ),
  ).rejects.toThrow(/monitor_results_group_location_uidx/);
  await run(); // idempotent
});
