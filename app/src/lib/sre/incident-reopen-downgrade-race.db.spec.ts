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

import { clearUnassignableOwners, lockOwnerMemberships, unassignRevokedUser, isAssignableUser } from "./incident-lifecycle";
import { sql } from "drizzle-orm";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `reopen_race_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const x = randomUUID();
let n = 0;
const resolvedIncident = async () => {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, assignee_user_id, commander_user_id)
    VALUES (${id}, ${org}, ${project}, ${++n}, 't', 'sev2', 'resolved', ${x}, ${x})`;
  return id;
};
const setRole = (role: string) => client.begin(async (sq) => {
  await sq`UPDATE member SET role = ${role} WHERE user_id = ${x} AND organization_id = ${org}`;
  await sq`UPDATE project_members SET role = ${role} WHERE user_id = ${x} AND project_id = ${project}`;
});

// Mirrors the org member route: membership FOR UPDATE, role change, then unassignRevokedUser.
const downgrade = (holdSeconds = 0) => mockDatabase.transaction(async (tx) => {
  await tx.execute(sql`SELECT id FROM member WHERE user_id = ${x} AND organization_id = ${org} FOR UPDATE`);
  await tx.execute(sql`UPDATE member SET role = 'project_viewer' WHERE user_id = ${x} AND organization_id = ${org}`);
  await tx.execute(sql`UPDATE project_members SET role = 'project_viewer' WHERE user_id = ${x} AND project_id = ${project}`);
  if (holdSeconds) await tx.execute(sql`SELECT pg_sleep(${holdSeconds})`);
  if (!(await isAssignableUser(org, project, x, tx as never))) await unassignRevokedUser(tx as never, { organizationId: org, projectIds: [project], userId: x });
});

// Mirrors both reopen paths: share-lock owner memberships, reopen the incident, clear owners who lost access.
const reopen = (id: string) => mockDatabase.transaction(async (tx) => {
  await lockOwnerMemberships(tx as never, { organizationId: org, projectId: project, userIds: [x, x] });
  await tx.execute(sql`UPDATE sre_incidents SET status = 'triggered', resolved_at = NULL WHERE id = ${id}`);
  await clearUnassignableOwners(tx as never, { organizationId: org, projectId: project, userIds: [x, x] });
});

const owners = async (id: string) => (await client`SELECT assignee_user_id AS a, commander_user_id AS c FROM sre_incidents WHERE id = ${id}`)[0]!;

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
  await client`INSERT INTO "user" (id, name, email) VALUES (${x}, 'x', ${`x-${x}@example.com`})`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${x}, 'project_editor', now())`;
  await client`INSERT INTO project_members (id, user_id, project_id, role) VALUES (${randomUUID()}, ${x}, ${project}, 'project_editor')`;
});

afterAll(async () => {
  // Without this the two postgres pools stay open and jest never exits.
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    try {
      await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    } finally {
      await maintenance.end({ timeout: 5 });
    }
  }
});

beforeEach(async () => { await setRole("project_editor"); });

it("a reopen that starts while a downgrade is in flight waits for it, then clears the owner", async () => {
  const id = await resolvedIncident();
  const down = downgrade(0.5);
  await new Promise((r) => setTimeout(r, 150));
  let reopened = false;
  const up = reopen(id).then(() => { reopened = true; });
  await new Promise((r) => setTimeout(r, 150));
  expect(reopened).toBe(false);
  await Promise.all([down, up]);
  expect(await owners(id)).toEqual({ a: null, c: null });
});

it("a reopen racing a downgrade never deadlocks and always ends with the owner cleared", async () => {
  for (let i = 0; i < 15; i++) {
    await setRole("project_editor");
    const id = await resolvedIncident();
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await expect(Promise.all([
      delay(i % 3).then(() => downgrade()),
      delay((i + 1) % 3).then(() => reopen(id)),
    ])).resolves.toBeDefined();
    expect(await owners(id)).toEqual({ a: null, c: null });
  }
});
