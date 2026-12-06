/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `deploy_tracking_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const migration = readFileSync(join(__dirname, "0098_deployment_tracking.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1, onnotice: () => {} });
  // The table as it stood before 0098.
  await client.unsafe(`CREATE TABLE sre_service_deployments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service_id uuid NOT NULL,
    source_ref varchar(255), deployed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now())`);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("keeps the ref on the newest of repeated (service, ref) rows so the unique index builds", async () => {
  const service = randomUUID();
  const other = randomUUID();
  await client`INSERT INTO sre_service_deployments (service_id, source_ref, created_at) VALUES
    (${service}, 'sha-1', now() - interval '2 hours'),
    (${service}, 'sha-1', now() - interval '1 hour'),
    (${service}, 'sha-2', now()),
    (${other}, 'sha-1', now() - interval '3 hours'),
    (${service}, NULL, now())`;

  await client.unsafe(migration.replaceAll("--> statement-breakpoint", ""));

  const rows = await client<{ service_id: string; source_ref: string | null; age: number }[]>`
    SELECT service_id, source_ref, extract(epoch from now() - created_at)::int / 3600 AS age
    FROM sre_service_deployments ORDER BY service_id, created_at`;
  const mine = rows.filter((r) => r.service_id === service).map((r) => [r.age, r.source_ref]);
  expect(mine).toEqual(expect.arrayContaining([[2, null], [1, "sha-1"], [0, "sha-2"], [0, null]]));
  expect(rows.find((r) => r.service_id === other)?.source_ref).toBe("sha-1");
  await expect(
    client`INSERT INTO sre_service_deployments (service_id, source_ref) VALUES (${service}, 'sha-1')`,
  ).rejects.toMatchObject({ code: "23505" });
});
