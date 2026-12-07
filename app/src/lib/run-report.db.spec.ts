/** @jest-environment node */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import { runs } from "@/db/schema";
import { runHasReportSql } from "./run-report";

const name = `run_report_${randomUUID().replaceAll("-", "")}`;
let admin: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  admin = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  client = postgres(url.toString(), { max: 1, onnotice: () => {} });
  db = drizzle(client);
  // Only the columns the query touches; both tables have an "id", which is what the bug confused.
  await client.unsafe(`CREATE TABLE runs (id uuid PRIMARY KEY);
    CREATE TABLE reports (id uuid PRIMARY KEY, entity_id text NOT NULL, entity_type text NOT NULL, s3_url text);`);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (admin) {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end({ timeout: 5 });
  }
});

const hasReport = async (id: string) =>
  (await db.select({ hasReport: runHasReportSql() }).from(runs).where(eq(runs.id, id)))[0]?.hasReport;

it("finds a run's stored report in a single-table select, and only a stored one", async () => {
  const [withReport, uploadFailed, none] = [randomUUID(), randomUUID(), randomUUID()];
  await client`INSERT INTO runs (id) VALUES (${withReport}), (${uploadFailed}), (${none})`;
  await client`INSERT INTO reports (id, entity_id, entity_type, s3_url) VALUES
    (${randomUUID()}, ${withReport}, 'job', 's3://bucket/r/index.html'),
    (${randomUUID()}, ${uploadFailed}, 'test', NULL)`;
  expect(await hasReport(withReport)).toBe(true);
  expect(await hasReport(uploadFailed)).toBe(false);
  expect(await hasReport(none)).toBe(false);
});
