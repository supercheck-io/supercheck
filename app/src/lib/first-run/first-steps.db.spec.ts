/** @jest-environment node */
// DB-backed: needs TEST_DATABASE_URL at a Postgres server where databases can be created.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { v7 as uuidv7 } from "uuid";
import * as schema from "@/db/schema";

jest.mock("server-only", () => ({}));
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn() }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkMonitorLimit: jest.fn(), checkTeamMemberLimit: jest.fn() }));

jest.mock("@/lib/on-call/plan", () => ({ hasOnCall: jest.fn() }));

import { checkTeamMemberLimit } from "@/lib/middleware/plan-enforcement";
import { encryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { hasOnCall } from "@/lib/on-call/plan";
import { checkPermissionWithContext, type ProjectPermissionContext } from "@/lib/rbac/middleware";
import { checkRolePermissionsClient, type Role } from "@/lib/rbac/permissions-client";
import { getFirstSteps } from "./first-steps";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `first_steps_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const [orgA, orgB, projA, projA2, projB, u1, u2] = Array.from({ length: 7 }, () => uuidv7());
const context = (organizationId = orgA, id = projA) => ({ userId: u1, organizationId, orgPendingDeletion: false, project: { id, userRole: "org_owner" } }) as unknown as ProjectPermissionContext;
const allow = (denied: string[] = []) => jest.mocked(checkPermissionWithContext).mockImplementation((resource, action) => !denied.includes(`${resource}:${action}`));

const addMonitor = async (name: string, project = projA, org = orgA, extra: { deleted?: boolean; type?: string; alert?: object } = {}) => {
  const id = uuidv7();
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status, frequency_minutes, alert_config, deleting_at)
    VALUES (${id}, ${org}, ${project}, ${name}, ${extra.type ?? "website"}, 'https://a.example/', 'up', 5, ${JSON.stringify((extra.alert ?? {}))}::jsonb, ${extra.deleted ? new Date().toISOString() : null})`;
  return id;
};
/** "in_progress" is saved the way the form's "no website" answer saves it. */
const setState = (status: string, firstId?: string) =>
  client`INSERT INTO project_setup_state (id, organization_id, project_id, status, skipped, draft) VALUES (${uuidv7()}, ${orgA}, ${projA}, ${status}, ${status === "in_progress" ? "{app}" : "{}"}::text[], ${JSON.stringify(firstId ? { created: { "first-run": firstId } } : {})}::jsonb)
    ON CONFLICT (project_id) DO UPDATE SET status = excluded.status, draft = excluded.draft`;
const audit = (action: string, details: object, org = orgA) =>
  client`INSERT INTO audit_logs (id, user_id, organization_id, action, details) VALUES (${uuidv7()}, ${u1}, ${org}, ${action}, ${JSON.stringify(details)}::jsonb)`;

beforeAll(async () => {
  process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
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
  mockDatabase = drizzle(client, { schema });
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${orgA}, 'Harbor Goods', ${orgA}, now()), (${orgB}, 'b', ${orgB}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${projA}, ${orgA}, 'pa', ${projA}), (${projA2}, ${orgA}, 'pa2', ${projA2}), (${projB}, ${orgB}, 'pb', ${projB})`;
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${u1}, 'Una', 'u1@example.com', true, now(), now()), (${u2}, 'Dos', 'u2@example.com', true, now(), now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${uuidv7()}, ${orgA}, ${u1}, 'org_owner', now())`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  allow();
  jest.mocked(hasOnCall).mockResolvedValue(true);
  jest.mocked(checkTeamMemberLimit).mockResolvedValue({ allowed: true, limit: 5, currentCount: 1, remaining: 4 } as never);
  for (const table of ["monitor_results", "monitors", "alert_history", "audit_logs", "status_pages", "notification_providers", "notification_policies", "escalation_policies", "project_setup_state", "invitation"]) await client`DELETE FROM ${client(table)}`;
  await client`DELETE FROM member WHERE user_id = ${u2}`;
});

describe("which projects get next steps", () => {
  it("shows them for an empty new project, one that started without a website, and one that used the first form", async () => {
    expect(await getFirstSteps(context())).toMatchObject({ visible: true, canStart: true, monitor: null });
    const id = await addMonitor("site");
    await setState("in_progress");
    expect(await getFirstSteps(context())).toMatchObject({ visible: true, canStart: false });
    await setState("completed", id);
    expect(await getFirstSteps(context())).toMatchObject({ visible: true, canStart: false });
  });

  it.each(["completed", "dismissed"])("never adds them to a project that was %s before they existed", async (status) => {
    await setState(status);
    await addMonitor("old");
    expect(await getFirstSteps(context())).toEqual({ visible: false, canStart: false, monitor: null });
  });

  it("never adds them to a project in use whose older setup was left half done", async () => {
    await setState("in_progress");
    await client`UPDATE project_setup_state SET skipped = '{}'`;
    expect((await getFirstSteps(context())).visible).toBe(true);
    await addMonitor("old");
    expect((await getFirstSteps(context())).visible).toBe(false);
    await client`UPDATE project_setup_state SET skipped = '{app}', draft = '{"completed":["alerts"]}'`;
    expect((await getFirstSteps(context())).visible).toBe(false);
  });

  it("never adds them to a project in use that has no setup at all", async () => {
    await addMonitor("old");
    expect((await getFirstSteps(context())).visible).toBe(false);
  });

  it("hides them, with their data, from someone who can only look", async () => {
    allow(["monitor:create", "notification:update", "invitation:create", "sre_incident:configure", "status_page:create", "status_page:update"]);
    const steps = await getFirstSteps(context());
    expect(steps).toEqual({ visible: false, canStart: false, monitor: null });
  });

  it.each([
    ["project_viewer", { visible: false }, []],
    ["project_editor", { visible: true }, ["alert", "statusPage"]],
    ["org_admin", { visible: true }, ["alert", "onCall", "statusPage", "team"]],
  ] as const)("gives a new %s only the steps the role may do", async (role, expected, keys) => {
    jest.mocked(checkPermissionWithContext).mockImplementation((resource, action) => checkRolePermissionsClient(role as Role, { [resource]: [action] }));
    const steps = await getFirstSteps(context());
    expect(steps).toMatchObject(expected);
    expect(Object.keys(steps).filter((key) => ["alert", "team", "onCall", "statusPage"].includes(key)).sort()).toEqual(keys);
  });

  it("leaves out on-call where it is not available", async () => {
    allow(["sre_incident:configure"]);
    const steps = await getFirstSteps(context());
    expect(steps.visible).toBe(true);
    expect(steps).not.toHaveProperty("onCall");
    allow();
    jest.mocked(hasOnCall).mockResolvedValue(false);
    expect(await getFirstSteps(context())).not.toHaveProperty("onCall");
  });

  it("says when the reader cannot make a schedule", async () => {
    expect((await getFirstSteps(context())).onCall).toEqual({ done: false, canSetUp: true });
    allow(["organization:update"]);
    expect((await getFirstSteps(context())).onCall).toEqual({ done: false, canSetUp: false });
  });
});

describe("the watched site", () => {
  it("is the first form's monitor with its last results, oldest first", async () => {
    await addMonitor("older");
    const id = await addMonitor("first");
    await setState("completed", id);
    await client`INSERT INTO monitor_results (id, monitor_id, checked_at, status, is_up, response_time_ms) VALUES
      (${uuidv7()}, ${id}, '2026-12-27T10:00:00Z', 'down', false, 900), (${uuidv7()}, ${id}, '2026-12-27T10:05:00Z', 'up', true, 182)`;
    expect((await getFirstSteps(context())).monitor).toEqual({
      id, name: "first", target: "https://a.example/", status: "up", responseTimeMs: 182, recent: [false, true], nextCheckAt: "2026-12-27T10:10:00.000Z",
    });
  });

  it("falls back to the oldest live web monitor, never one of another project", async () => {
    await setState("in_progress");
    await addMonitor("elsewhere", projA2);
    await addMonitor("other org", projB, orgB);
    await addMonitor("gone", projA, orgA, { deleted: true });
    await addMonitor("heartbeat", projA, orgA, { type: "heartbeat" });
    expect((await getFirstSteps(context())).monitor).toBeNull();
    await addMonitor("mine");
    expect((await getFirstSteps(context())).monitor?.name).toBe("mine");
  });
});

describe("ticks", () => {
  const ticks = async () => {
    const steps = await getFirstSteps(context());
    return [steps.alert?.done, steps.team?.done, steps.onCall?.done, steps.statusPage?.done];
  };

  it("start open, and ignore other projects, other organizations and failed tests", async () => {
    await setState("in_progress");
    const policy = uuidv7();
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policy}, ${orgA}, ${projA2}, 'other', '[{}]')`;
    await audit("on_call_test_page_sent", { resourceId: policy });
    await audit("notification_provider_test_sent", { success: true, metadata: { projectId: projA2 } });
    await audit("notification_provider_test_sent", { success: false, metadata: { projectId: projA } });
    await audit("notification_provider_test_sent", { success: true, metadata: { projectId: projA } }, orgB);
    await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain, status) VALUES (${uuidv7()}, ${orgA}, ${projA2}, 's', 'other-page', 'published')`;
    expect(await ticks()).toEqual([false, false, false, false]);
  });

  it("suggest an address for the page to make, while there is none and the install has a domain for it", async () => {
    const first = await addMonitor("site");
    await setState("completed", first);
    const suggested = async () => (await getFirstSteps(context())).statusPage;
    process.env.STATUS_PAGE_DOMAIN = "localhost";
    expect(await suggested()).toEqual({ done: false });
    process.env.STATUS_PAGE_DOMAIN = "example.test";
    expect(await suggested()).toEqual({ done: false, newAddress: "a-example-status" });
    await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain, status) VALUES (${uuidv7()}, ${orgA}, ${projA}, 's', 'first-draft', 'draft')`;
    expect(await suggested()).toEqual({ done: false });
    delete process.env.STATUS_PAGE_DOMAIN;
  });

  it("follow what really happened", async () => {
    await setState("in_progress");
    const policy = uuidv7();
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policy}, ${orgA}, ${projA}, 'mine', '[{}]')`;
    const use = () => client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${uuidv7()}, ${orgA}, ${projA}, ${policy}, now())`;
    await use();
    expect((await getFirstSteps(context())).onCall?.done).toBe(false);
    await client`DELETE FROM notification_policies`;
    await audit("on_call_test_page_sent", { resourceId: policy });
    // Tested, but no incident would use it.
    expect((await getFirstSteps(context())).onCall?.done).toBe(false);
    const service = uuidv7();
    await client`INSERT INTO sre_services (id, organization_id, project_id, name, escalation_policy_id, escalation_policy_since) VALUES (${service}, ${orgA}, ${projA}, 'api', ${policy}, now())`;
    expect((await getFirstSteps(context())).onCall?.done).toBe(true);
    await client`DELETE FROM sre_services`;
    await use();
    await audit("notification_provider_test_sent", { success: true, metadata: { projectId: projA } });
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${uuidv7()}, ${orgA}, ${u2}, 'project_viewer', now())`;
    const draft = uuidv7();
    await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain, status) VALUES (${draft}, ${orgA}, ${projA}, 's', 'my-page', 'draft')`;
    const steps = await getFirstSteps(context());
    expect(steps.statusPage).toEqual({ done: false });
    expect(steps.team).toEqual({ done: true, used: 2, limit: 5 });
    await client`UPDATE status_pages SET status = 'published'`;
    expect(await ticks()).toEqual([true, true, true, true]);
  });

  it.each([
    ["nobody is invited", null, false, 1],
    ["an invitation is waiting", { status: "pending", expires: "1 day" }, true, 2],
    ["the invitation expired", { status: "pending", expires: "-1 day" }, false, 1],
    ["the invitation was cancelled", { status: "cancelled", expires: "1 day" }, false, 1],
  ])("ticks the team step when someone was asked: %s", async (_case, invite, done, used) => {
    await setState("in_progress");
    if (invite) await client`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id) VALUES (${uuidv7()}, ${orgA}, 'new@example.com', 'project_viewer', ${invite.status}, now() + ${invite.expires}::interval, ${u1})`;
    expect((await getFirstSteps(context())).team).toEqual({ done, used, limit: 5 });
  });

  it("ticks the team step when someone joined", async () => {
    await setState("in_progress");
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${uuidv7()}, ${orgA}, ${u2}, 'project_viewer', now())`;
    expect((await getFirstSteps(context())).team).toEqual({ done: true, used: 2, limit: 5 });
  });

  it("tests the channel the first monitor alerts, and shows its address", async () => {
    const add = async (emails: string, project = projA) => {
      const id = uuidv7();
      await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config) VALUES (${id}, ${orgA}, ${project}, 'n', 'email', ${JSON.stringify(encryptNotificationProviderConfig({ emails } as never, project))}::jsonb)`;
      return id;
    };
    await add("other@example.com", projA2);
    await add("old@example.com");
    const channel = await add("priya@example.com");
    await setState("completed", await addMonitor("site", projA, orgA, { alert: { notificationProviders: [channel] } }));
    expect((await getFirstSteps(context())).alert).toEqual({ done: false, channelId: channel, address: "priya@example.com" });
    // The steps still show when its settings cannot be read.
    await client`UPDATE notification_providers SET config = '{"encrypted":true,"version":1,"payload":"broken"}'::jsonb WHERE id = ${channel}`;
    expect((await getFirstSteps(context())).alert).toEqual({ done: false, channelId: channel, address: null });
  });
});
