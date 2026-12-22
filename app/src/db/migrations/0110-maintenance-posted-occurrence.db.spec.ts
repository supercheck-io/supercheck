/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `maintenance_posted_occurrence_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const migration = readFileSync(join(__dirname, "0110_maintenance_posted_occurrence.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  await client.unsafe(`
    CREATE TABLE maintenance_windows (id text PRIMARY KEY, occurrence_starts_at timestamptz, cancelled_at timestamptz, completed_at timestamptz);
    CREATE TABLE maintenance_window_status_pages (window_id text, status_page_id text);
    CREATE TABLE incidents (maintenance_window_id text, status_page_id text, scheduled_for timestamptz);
  `);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("records only the pages of live windows whose upcoming occurrence is already posted", async () => {
  await client.unsafe(`
    INSERT INTO maintenance_windows VALUES
      ('cancelled', '2100-01-02 03:00Z', now(), NULL),
      ('completed', '2100-01-02 03:00Z', NULL, now()),
      ('past', '2020-01-02 03:00Z', NULL, NULL),
      ('posted', '2100-01-02 03:00Z', NULL, NULL),
      ('previous', '2100-01-02 03:00Z', NULL, NULL);
    INSERT INTO maintenance_window_status_pages VALUES
      ('cancelled', 'a'), ('completed', 'a'), ('past', 'a'), ('posted', 'a'), ('posted', 'b'), ('previous', 'a');
    INSERT INTO incidents VALUES
      ('cancelled', 'a', '2100-01-02 03:00Z'),
      ('completed', 'a', '2100-01-02 03:00Z'),
      ('past', 'a', '2020-01-02 03:00Z'),
      ('posted', 'a', '2100-01-02 03:00Z'),
      ('previous', 'a', '2100-01-01 03:00Z'),
      (NULL, 'b', '2100-01-02 03:00Z');
  `);
  await client.unsafe(migration);
  const rows = await client`SELECT window_id, status_page_id, posted_occurrence_starts_at AS posted FROM maintenance_window_status_pages ORDER BY 1, 2`;
  expect(rows.map((row) => [row.window_id, row.status_page_id, row.posted?.toISOString() ?? null])).toEqual([
    ["cancelled", "a", null],
    ["completed", "a", null],
    ["past", "a", null],
    ["posted", "a", "2100-01-02T03:00:00.000Z"],
    ["posted", "b", null],
    ["previous", "a", null],
  ]);
});
