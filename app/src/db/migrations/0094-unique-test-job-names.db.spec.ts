/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { isNameConflictViolation } from "@/lib/name-conflict-error";

const databaseName = `unique_names_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const read = (file: string) => readFileSync(join(__dirname, file), "utf8");
const testsMigration = read("0094_tests_unique_titles.sql");
const jobsMigration = read("0095_jobs_unique_names.sql");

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

const thrown = async (promise: PromiseLike<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
};

it("builds each index in its own no-transaction, idempotent file", async () => {
  for (const migration of [testsMigration, jobsMigration]) {
    expect(migration).toMatch(/^-- supercheck:no-transaction$/m);
    await client.unsafe(migration);
    await client.unsafe(migration);
  }
  expect(testsMigration).not.toContain("jobs_project_lower_name_idx");
  expect(jobsMigration).not.toContain("tests_project_lower_title_idx");
});

it("matches the app's normalization: case, surrounding space, tabs and newlines, and Unicode form, per project", async () => {
  const [p1, p2] = [randomUUID(), randomUUID()];
  await client`INSERT INTO tests (project_id, title) VALUES (${p1}, 'Café')`;
  for (const title of ["  café ", "\tCAFÉ\n", "Café"]) {
    const error = await thrown(client`INSERT INTO tests (project_id, title) VALUES (${p1}, ${title})`);
    expect(error).toMatchObject({ code: "23505", constraint_name: "tests_project_lower_title_idx" });
  }
  await client`INSERT INTO tests (project_id, title) VALUES (${p2}, 'café')`;
});

it("rejects a duplicate live job name but frees the name of a job being deleted", async () => {
  const p = randomUUID();
  await client`INSERT INTO jobs (project_id, name) VALUES (${p}, 'Nightly')`;
  const error = await thrown(client`INSERT INTO jobs (project_id, name) VALUES (${p}, ' NIGHTLY')`);
  expect(error).toMatchObject({ code: "23505", constraint_name: "jobs_project_lower_name_idx" });
  await client`UPDATE jobs SET deleting_at = now() WHERE project_id = ${p}`;
  await client`INSERT INTO jobs (project_id, name) VALUES (${p}, 'Nightly')`;
});

describe("isNameConflictViolation on real postgres-js errors", () => {
  it("recognises a violation thrown directly", async () => {
    const p = randomUUID();
    await client`INSERT INTO tests (project_id, title) VALUES (${p}, 'A')`;
    expect(isNameConflictViolation(await thrown(client`INSERT INTO tests (project_id, title) VALUES (${p}, 'a')`))).toBe(true);
  });

  it("recognises a violation thrown inside a transaction", async () => {
    const p = randomUUID();
    await client`INSERT INTO jobs (project_id, name) VALUES (${p}, 'B')`;
    const error = await thrown(
      client.begin(async (tx) => {
        await tx`INSERT INTO jobs (project_id, name) VALUES (${p}, 'other')`;
        await tx`INSERT INTO jobs (project_id, name) VALUES (${p}, 'b')`;
      }),
    );
    expect(isNameConflictViolation(error)).toBe(true);
  });

  it("ignores other unique violations", async () => {
    const id = randomUUID();
    await client`INSERT INTO tests (id, project_id, title) VALUES (${id}, ${randomUUID()}, 'pk')`;
    expect(isNameConflictViolation(await thrown(client`INSERT INTO tests (id, project_id, title) VALUES (${id}, ${randomUUID()}, 'pk2')`))).toBe(false);
  });
});
