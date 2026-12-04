/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `incident_open_source_key_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const migration = readFileSync(join(__dirname, "0094_incident_open_source_key.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  await client.unsafe(`CREATE TABLE sre_incidents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status varchar(25) NOT NULL DEFAULT 'triggered')`);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("applies over existing duplicate open incidents, twice, and then allows one open incident per key", async () => {
  // Pre-existing duplicates (all with a NULL key) must not break the index build.
  await client`INSERT INTO sre_incidents (status) VALUES ('triggered'), ('triggered')`;
  await client.unsafe(migration);
  await client.unsafe(migration);

  await client`INSERT INTO sre_incidents (status, open_source_key) VALUES ('resolved', 'monitor:a')`;
  await client`INSERT INTO sre_incidents (status, open_source_key) VALUES ('resolved', 'monitor:a')`;
  await client`INSERT INTO sre_incidents (status, open_source_key) VALUES ('triggered', 'monitor:a')`;
  await expect(client`INSERT INTO sre_incidents (status, open_source_key) VALUES ('investigating', 'monitor:a')`).rejects.toMatchObject({ code: "23505" });
  // Another source, and keyless (person-declared) incidents are unaffected.
  await client`INSERT INTO sre_incidents (status, open_source_key) VALUES ('triggered', 'job:b')`;
  await client`INSERT INTO sre_incidents (status) VALUES ('triggered')`;
  // Reopening a resolved one while another is open is the same violation.
  await expect(client`UPDATE sre_incidents SET status = 'triggered' WHERE open_source_key = 'monitor:a' AND status = 'resolved'`).rejects.toMatchObject({ code: "23505" });
});
