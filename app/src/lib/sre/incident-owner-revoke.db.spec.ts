/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(), queueLogger: { error: jest.fn() } }));

import { unassignRevokedUser } from "./incident-lifecycle";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `owner_revoke_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const x = randomUUID();
const y = randomUUID();
let n = 0;
const incident = async (assignee: string | null, commander: string | null, status = "triggered") => {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, assignee_user_id, commander_user_id)
    VALUES (${id}, ${org}, ${project}, ${++n}, 't', 'sev2', ${status}, ${assignee}, ${commander})`;
  return id;
};
const row = async (id: string) => (await client`SELECT assignee_user_id AS a, commander_user_id AS c FROM sre_incidents WHERE id = ${id}`)[0]!;
const events = async (id: string) => (await client`SELECT event_data->>'state' AS state FROM sre_incident_timeline_events WHERE incident_id = ${id} ORDER BY state`).map((r) => r.state);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client.unsafe("SET session_replication_role = replica");
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, ${new Date().toISOString()})`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("clears only the revoked user's columns on open incidents, with one event per column held", async () => {
  const both = await incident(x, x);
  const assigneeOnly = await incident(x, y);
  const commanderOnly = await incident(y, x);
  const other = await incident(y, y);
  const closed = await incident(x, x, "resolved");
  await mockDatabase.transaction((tx) => unassignRevokedUser(tx as never, { organizationId: org, projectIds: [project], userId: x }));
  expect(await row(both)).toEqual({ a: null, c: null });
  expect(await row(assigneeOnly)).toEqual({ a: null, c: y });
  expect(await row(commanderOnly)).toEqual({ a: y, c: null });
  expect(await row(other)).toEqual({ a: y, c: y });
  expect(await row(closed)).toEqual({ a: x, c: x });
  expect(await events(both)).toEqual(["assigned", "commander_changed"]);
  expect(await events(assigneeOnly)).toEqual(["assigned"]);
  expect(await events(commanderOnly)).toEqual(["commander_changed"]);
  expect(await events(other)).toEqual([]);
  expect(await events(closed)).toEqual([]);
});

it("does not deadlock when two users with swapped roles are revoked concurrently", async () => {
  for (let i = 0; i < 20; i++) {
    await incident(x, y);
    await incident(y, x);
  }
  const run = (userId: string) => mockDatabase.transaction((tx) => unassignRevokedUser(tx as never, { organizationId: org, projectIds: [project], userId }));
  await expect(Promise.all([run(x), run(y)])).resolves.toBeDefined();
});
