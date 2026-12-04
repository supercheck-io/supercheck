/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `unique_names_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const migration = readFileSync(join(__dirname, "0094_tests_jobs_unique_names.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1, onnotice: () => {} });
  await client.unsafe(`CREATE TABLE tests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, title varchar(255) NOT NULL)`);
  await client.unsafe(`CREATE TABLE jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, name varchar(255) NOT NULL, deleting_at timestamptz)`);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

// The runner executes a no-transaction file statement by statement; CONCURRENTLY cannot share a transaction.
const runMigration = async () => {
  for (const statement of migration.split("--> statement-breakpoint")) await client.unsafe(statement);
};

const violation = async (promise: PromiseLike<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; constraint_name?: string };
  }
  return null;
};

it("is a no-transaction, idempotent concurrent build", async () => {
  expect(migration).toMatch(/^-- supercheck:no-transaction$/m);
  await runMigration();
  await runMigration();
});

it("rejects a second test whose title differs only by case or surrounding spaces, per project", async () => {
  const [p1, p2] = [randomUUID(), randomUUID()];
  await client`INSERT INTO tests (project_id, title) VALUES (${p1}, 'Checkout')`;
  const error = await violation(client`INSERT INTO tests (project_id, title) VALUES (${p1}, '  checkout ')`);
  expect(error).toMatchObject({ code: "23505", constraint_name: "tests_project_lower_title_idx" });
  await client`INSERT INTO tests (project_id, title) VALUES (${p2}, 'checkout')`;
});

it("rejects a duplicate live job name but frees the name of a job being deleted", async () => {
  const p = randomUUID();
  await client`INSERT INTO jobs (project_id, name) VALUES (${p}, 'Nightly')`;
  const error = await violation(client`INSERT INTO jobs (project_id, name) VALUES (${p}, ' NIGHTLY')`);
  expect(error).toMatchObject({ code: "23505", constraint_name: "jobs_project_lower_name_idx" });
  await client`UPDATE jobs SET deleting_at = now() WHERE project_id = ${p}`;
  await client`INSERT INTO jobs (project_id, name) VALUES (${p}, 'Nightly')`;
});
