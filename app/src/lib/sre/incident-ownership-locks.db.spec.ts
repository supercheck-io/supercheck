/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(), queueLogger: { error: jest.fn() } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/sre/lapsed-org-gate", () => ({ lapsedWriteBlock: async () => null }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreIncidentCreateRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("@/sre/lib/auto-investigate", () => ({ maybeAutoInvestigateOnOpen: jest.fn(async () => undefined) }));
jest.mock("@/lib/status-page-incident-core", () => ({ createStatusPageIncident: jest.fn(), findStatusPageTargetError: jest.fn() }));

import { acknowledgeIncident, getDefaultAssigneeId, isAssignableUser, listAssignableUsers, unassignableProjectIds } from "./incident-lifecycle";
import { createManualIncident } from "./manual-incident";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `ownership_locks_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const x = randomUUID(); // the member whose role is downgraded
const actorId = randomUUID(); // an org owner, who stays assignable
const service = randomUUID();
let n = 0;
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

const setRole = (role: string) => client.begin(async (sq) => {
  await sq`UPDATE member SET role = ${role} WHERE user_id = ${x} AND organization_id = ${org}`;
  await sq`UPDATE project_members SET role = ${role} WHERE user_id = ${x} AND project_id = ${project}`;
});
// Mirrors the org member route: membership FOR UPDATE, role change, hold, commit.
const downgrade = (holdSeconds: number) => mockDatabase.transaction(async (tx) => {
  await tx.execute(sql`SELECT id FROM member WHERE user_id = ${x} AND organization_id = ${org} FOR UPDATE`);
  await tx.execute(sql`UPDATE member SET role = 'project_viewer' WHERE user_id = ${x} AND organization_id = ${org}`);
  await tx.execute(sql`UPDATE project_members SET role = 'project_viewer' WHERE user_id = ${x} AND project_id = ${project}`);
  await tx.execute(sql`SELECT pg_sleep(${holdSeconds})`);
});
const incident = async () => {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status)
    VALUES (${id}, ${org}, ${project}, ${++n}, 't', 'sev2', 'triggered')`;
  return id;
};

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
  client = postgres(url.toString(), { max: 6, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, ${new Date().toISOString()})`;
  for (const id of [project, otherProject]) await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${org}, 'p', ${id})`;
  for (const id of [x, actorId]) await client`INSERT INTO "user" (id, name, email) VALUES (${id}, 'u', ${`u-${id}@example.com`})`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${x}, 'project_editor', now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${actorId}, 'org_owner', now())`;
  await client`INSERT INTO project_members (id, user_id, project_id, role) VALUES (${randomUUID()}, ${x}, ${project}, 'project_editor')`;
  await client`INSERT INTO sre_services (id, organization_id, project_id, name, owner_user_id) VALUES (${service}, ${org}, ${project}, 's', ${x})`;
});

beforeEach(async () => { await setRole("project_editor"); });

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("acknowledge started during a downgrade waits for it and does not claim the incident for the downgraded member", async () => {
  const id = await incident();
  const down = downgrade(0.6);
  await delay(150);
  await Promise.all([down, acknowledgeIncident({ organizationId: org, projectId: project, userId: x }, id)]);
  const [row] = await client`SELECT assignee_user_id AS a, acknowledged_at AS ack FROM sre_incidents WHERE id = ${id}`;
  expect(row!.ack).not.toBeNull();
  expect(row!.a).toBeNull();
});

it("the default assignee is read after a downgrade in flight commits", async () => {
  const down = downgrade(0.6);
  await delay(150);
  const [, assignee] = await Promise.all([
    down,
    mockDatabase.transaction((tx) => getDefaultAssigneeId(tx as never, { organizationId: org, projectId: project, serviceId: service })),
  ]);
  expect(assignee).toBeNull();
});

it("a manual incident does not take a commander downgraded while it was being created", async () => {
  const down = downgrade(0.6);
  await delay(150);
  const result = await createManualIncident(
    { userId: actorId, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "org_owner" } } as never,
    { title: "t", commanderUserId: x, primaryServiceId: service },
    "api",
  );
  await down;
  expect(result).toMatchObject({ ok: false, code: "invalid" });
  expect(await client`SELECT id FROM sre_incidents WHERE title = 't' AND commander_user_id = ${x}`).toHaveLength(0);
});

it("unassignableProjectIds answers like isAssignableUser for every org and project role pair, in one query", async () => {
  await client`INSERT INTO project_members (id, user_id, project_id, role) VALUES (${randomUUID()}, ${x}, ${otherProject}, 'project_viewer') ON CONFLICT DO NOTHING`;
  const ids = [project, otherProject];
  const expected = async (user: string) => {
    const out: string[] = [];
    for (const id of ids) if (!(await isAssignableUser(org, id, user, mockDatabase as never))) out.push(id);
    return out;
  };
  const select = jest.spyOn(mockDatabase, "select");
  const orgRoles = ["org_owner", "org_admin", "project_admin", "project_editor", "project_viewer"];
  const projectRoles = ["project_admin", "project_editor", "project_viewer"];
  for (const orgRole of orgRoles) {
    for (const projectRole of projectRoles) {
      await client`UPDATE member SET role = ${orgRole} WHERE user_id = ${x}`;
      // The other project keeps a viewer role, so the answer differs per project.
      await client`UPDATE project_members SET role = ${projectRole} WHERE user_id = ${x} AND project_id = ${project}`;
      const want = await expected(x);
      select.mockClear();
      expect({ orgRole, projectRole, got: await unassignableProjectIds(org, ids, x, mockDatabase as never) }).toEqual({ orgRole, projectRole, got: want });
      expect(select).toHaveBeenCalledTimes(1);
    }
  }
  expect(await unassignableProjectIds(org, [], x, mockDatabase as never)).toEqual([]);
  expect(await unassignableProjectIds(org, ids, randomUUID(), mockDatabase as never)).toEqual(ids);
  expect(await unassignableProjectIds(org, ids, "not-a-uuid", mockDatabase as never)).toEqual(ids);
  select.mockRestore();
});

it("a suspended person cannot be given an incident until the suspension ends", async () => {
  await client`UPDATE member SET role = 'project_editor' WHERE user_id = ${x}`;
  await client`UPDATE project_members SET role = 'project_editor' WHERE user_id = ${x} AND project_id = ${project}`;
  const answer = async () => {
    const executor = mockDatabase as never;
    const people = await listAssignableUsers(org, project, executor);
    const assignable = await isAssignableUser(org, project, x, executor);
    expect(people.some(({ id }) => id === x)).toBe(assignable);
    expect(await unassignableProjectIds(org, [project], x, executor)).toEqual(assignable ? [] : [project]);
    return assignable;
  };
  expect(await answer()).toBe(true);
  for (const [banned, expires, expected] of [[true, null, false], [true, "tomorrow", false], [true, "yesterday", true], [false, null, true]] as const) {
    await client`UPDATE "user" SET banned = ${banned}, ban_expires = ${expires}::timestamptz WHERE id = ${x}`;
    expect({ banned, expires, assignable: await answer() }).toEqual({ banned, expires, assignable: expected });
  }
});
