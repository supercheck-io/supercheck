/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `deploy_ref_env_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const migration = readFileSync(join(__dirname, "0103_deployment_source_ref_per_environment.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1, onnotice: () => {} });
  // The table as 0100 left it.
  await client.unsafe(`CREATE TABLE sre_service_deployments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service_id uuid NOT NULL,
    source_ref varchar(255), environment varchar(50) NOT NULL DEFAULT 'production')`);
  await client.unsafe(`CREATE UNIQUE INDEX sre_service_deployments_service_source_ref_unique_idx
    ON sre_service_deployments USING btree (service_id, source_ref) WHERE source_ref IS NOT NULL`);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

// The runner executes the statements one by one (split on the breakpoint marker); so does this test.
const runMigration = async () => {
  for (const statement of migration.split("--> statement-breakpoint").map((part) => part.replace(/^--.*$/gm, "").replace(/;\s*$/, "").trim()).filter(Boolean)) {
    await client.unsafe(statement);
  }
};

it("lets one ref deploy to each environment, still one deploy per environment, and can run twice", async () => {
  const service = randomUUID();
  await client`INSERT INTO sre_service_deployments (service_id, source_ref, environment) VALUES (${service}, 'sha-1', 'production')`;
  await expect(
    client`INSERT INTO sre_service_deployments (service_id, source_ref, environment) VALUES (${service}, 'sha-1', 'staging')`,
  ).rejects.toThrow(/duplicate key/);

  await runMigration();
  await runMigration();

  await client`INSERT INTO sre_service_deployments (service_id, source_ref, environment) VALUES (${service}, 'sha-1', 'staging')`;
  await expect(
    client`INSERT INTO sre_service_deployments (service_id, source_ref, environment) VALUES (${service}, 'sha-1', 'staging')`,
  ).rejects.toThrow(/duplicate key/);
  // No ref: never unique.
  await client`INSERT INTO sre_service_deployments (service_id, environment) VALUES (${service}, 'staging'), (${service}, 'staging')`;
  const indexes = await client<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE tablename = 'sre_service_deployments'`;
  expect(indexes.map((i) => i.indexname)).not.toContain("sre_service_deployments_service_source_ref_unique_idx");
});
