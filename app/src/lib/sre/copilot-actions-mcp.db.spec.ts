/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";
import { z } from "zod";

// `var`, not `let`: an import below touches `db` while the module graph loads, before a `let` would exist.
var mockDatabase: ReturnType<typeof drizzle<typeof schema>> | undefined;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase as ReturnType<typeof drizzle<typeof schema>>; } }));

// The real MCP tools run; only the services behind them are replaced, to check the arguments that reach them.
jest.mock("@/lib/maintenance/windows", () => ({
  ...jest.requireActual("@/lib/maintenance/windows"),
  createMaintenanceWindow: jest.fn(async () => ({ ok: true, window: { id: "w1", state: "scheduled", occurrenceStartsAt: null, occurrenceEndsAt: null }, overlapsWith: [{ id: "w0", title: "Other" }] })),
}));
jest.mock("@/lib/sre/incident-notifier", () => ({ ...jest.requireActual("@/lib/sre/incident-notifier"), notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ ...jest.requireActual("@/lib/sre/sre-rate-limiter"), checkSreIncidentUpdateRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(), queueLogger: { error: jest.fn() } }));

import { createMaintenanceWindow } from "@/lib/maintenance/windows";
import { logAuditEvent } from "@/lib/audit-logger";
import { cancelPendingCopilotActions, decideCopilotAction, getCopilotAction, proposeCopilotAction, restoreCancelledCopilotActions } from "./copilot-actions";
import { appendSreMessage } from "@/sre/lib/session-store";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `copilot_actions_mcp_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const otherOrg = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const outsider = randomUUID();
const incident = randomUUID();
const foreignIncident = randomUUID();
const conversation = randomUUID();

const ctx = (userId = alice, userRole = "project_editor", projectId = project) => ({
  userId,
  organizationId: org,
  orgPendingDeletion: false,
  project: { id: projectId, userRole },
});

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
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  await client.unsafe("SET session_replication_role = replica");
  const now = new Date().toISOString();
  for (const [id, slug] of [[org, "o1"], [otherOrg, "o2"]]) await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, ${slug}, ${slug}, ${now})`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', 'p'), (${otherProject}, ${org}, 'q', 'q')`;
  for (const [id, name] of [[alice, "Alice"], [bob, "Bob"], [outsider, "Outsider Secret Name"]]) await client`INSERT INTO "user" (id, name, email) VALUES (${id}, ${name}, ${`${id}@example.com`})`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${alice}, 'project_editor', ${now}), (${randomUUID()}, ${org}, ${bob}, 'project_editor', ${now}), (${randomUUID()}, ${otherOrg}, ${outsider}, 'org_owner', ${now})`;
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) VALUES (${incident}, ${org}, ${project}, 7, 'Checkout slow', 'sev2', 'triggered'), (${foreignIncident}, ${org}, ${otherProject}, 8, 'Other', 'sev3', 'triggered')`;
  await client`INSERT INTO sre_chat_conversations (id, organization_id, project_id, user_id) VALUES (${conversation}, ${org}, ${project}, ${alice})`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("runs a confirmed maintenance window through the real MCP tool: one-off, no status page, audited", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "create_maintenance_window", {
    title: "Database upgrade", scope: "project", timezone: "Europe/Berlin", startsOn: "2099-12-05", localStartTime: "02:00", durationMinutes: 30,
  });
  const view = await decideCopilotAction(ctx(), actionId, "confirm");
  expect(view).toEqual(expect.objectContaining({ status: "succeeded", outcome: "Scheduled. It overlaps 1 other maintenance window." }));
  expect(createMaintenanceWindow).toHaveBeenCalledWith(
    expect.objectContaining({ userId: alice, organizationId: org, project: { id: project, userRole: "project_editor" } }),
    expect.objectContaining({ title: "Database upgrade", scope: "project", recurrence: "once", statusPages: [], timezone: "Europe/Berlin", startsOn: "2099-12-05", localStartTime: "02:00", durationMinutes: 30 }),
    "mcp",
  );
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "mcp_tool_call", resource: "create_maintenance_window", metadata: expect.objectContaining({ clientId: "copilot" }) }));
});

it("acknowledges only the outage its card was about", async () => {
  const taken = async () => (await client`SELECT acknowledged_at IS NOT NULL AS taken FROM sre_incidents WHERE id = ${incident}`)[0]!.taken;
  const card = async () => (await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident })).actionId;
  const old = await card();
  await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${incident}`;
  expect(await decideCopilotAction(ctx(), old, "confirm")).toMatchObject({ status: "failed", outcome: expect.stringContaining("opened again") });
  expect(await taken()).toBe(false);
  expect(await decideCopilotAction(ctx(), await card(), "confirm")).toMatchObject({ status: "succeeded", outcome: "Acknowledged." });
  expect(await taken()).toBe(true);
});

it("refuses an impossible time before it reaches the card", async () => {
  await expect(proposeCopilotAction(ctx(), conversation, "create_maintenance_window", {
    title: "x", scope: "project", timezone: "Europe/Berlin", startsOn: "2026-02-30", localStartTime: "25:99", durationMinutes: 30,
  })).rejects.toMatchObject({ code: "invalid" });
});

it("refuses IDs that do not fit the scope before they reach the card", async () => {
  const window = { title: "x", timezone: "Europe/Berlin", startsOn: "2099-12-05", localStartTime: "02:00", durationMinutes: 30, monitorIds: [crypto.randomUUID()] };
  await expect(proposeCopilotAction(ctx(), conversation, "create_maintenance_window", { ...window, scope: "project" }))
    .rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("covers every monitor") });
  await expect(proposeCopilotAction(ctx(), conversation, "create_maintenance_window", { ...window, scope: "monitors", serviceIds: [crypto.randomUUID()] }))
    .rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("takes only monitor IDs") });
});

it("refuses a start that has passed before it reaches the card, but not the current minute", async () => {
  const at = (minutesAgo: number) => {
    const start = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    return { title: "x", scope: "project", timezone: "UTC", startsOn: start.slice(0, 10), localStartTime: start.slice(11, 16), durationMinutes: 120 };
  };
  await expect(proposeCopilotAction(ctx(), conversation, "create_maintenance_window", at(30))).rejects.toMatchObject({ code: "invalid", message: "The start must be in the future." });
  await expect(proposeCopilotAction(ctx(), conversation, "create_maintenance_window", at(0))).resolves.toHaveProperty("actionId");
  await client`DELETE FROM sre_copilot_actions`;
});

it("cancels the waiting proposals of a replaced reply, and only those", async () => {
  const input = { title: "x", scope: "project", timezone: "Europe/Berlin", startsOn: "2099-12-05", localStartTime: "02:00", durationMinutes: 30 };
  const first = await proposeCopilotAction(ctx(), conversation, "create_maintenance_window", input);
  const second = await proposeCopilotAction(ctx(), conversation, "create_maintenance_window", input);
  await cancelPendingCopilotActions(ctx(bob), [first.actionId]);
  expect(await getCopilotAction(ctx(), first.actionId)).toEqual(expect.objectContaining({ status: "pending" }));
  await cancelPendingCopilotActions(ctx(), [first.actionId]);
  expect(await getCopilotAction(ctx(), first.actionId)).toEqual(expect.objectContaining({ status: "cancelled", outcome: expect.stringMatching(/regenerated/) }));
  expect(await getCopilotAction(ctx(), second.actionId)).toEqual(expect.objectContaining({ status: "pending" }));
});

const session = { organizationId: org, projectId: project, userId: alice, conversationId: conversation };
const savedReply = async (ids: string[]) =>
  (await appendSreMessage({ ...session, role: "assistant", content: "Review it", attachments: [{ type: "copilot_actions", ids }] })).id;

it("two tabs regenerate one reply: whichever ends last, the replaced reply's proposal cannot run", async () => {
  const input = { title: "x", scope: "project", timezone: "Europe/Berlin", startsOn: "2099-12-05", localStartTime: "02:00", durationMinutes: 30 };
  for (const emptyTabEndsLast of [true, false]) {
    await client`DELETE FROM sre_copilot_actions`;
    const { actionId } = await proposeCopilotAction(ctx(), conversation, "create_maintenance_window", input);
    const reply = await savedReply([actionId]);
    const cancelled = await cancelPendingCopilotActions(ctx(), [actionId]);
    const restore = () => restoreCancelledCopilotActions(ctx(), cancelled, reply);
    const replace = () => appendSreMessage({ ...session, role: "assistant", content: "New answer" }, { supersedeMessageId: reply });
    for (const step of emptyTabEndsLast ? [replace, restore] : [restore, replace]) await step();
    expect(await getCopilotAction(ctx(), actionId)).toEqual(expect.objectContaining({ status: "cancelled", outcome: expect.stringMatching(/regenerated/) }));
    await expect(decideCopilotAction(ctx(), actionId, "confirm")).rejects.toMatchObject({ code: "conflict" });
  }
  await client`DELETE FROM sre_copilot_actions`;
});

it("gives back only the proposals the regeneration itself cancelled", async () => {
  await client`DELETE FROM sre_copilot_actions`;
  const propose = async () => (await proposeCopilotAction(ctx(), conversation, "create_maintenance_window", { title: "x", scope: "project", timezone: "Europe/Berlin", startsOn: "2099-12-05", localStartTime: "02:00", durationMinutes: 30 })).actionId;
  const [waiting, declined] = [await propose(), await propose()];
  const reply = await savedReply([waiting, declined]);
  await decideCopilotAction(ctx(), declined, "cancel");
  const cancelled = await cancelPendingCopilotActions(ctx(), [waiting, declined]);
  expect(cancelled).toEqual([waiting]);
  await restoreCancelledCopilotActions(ctx(bob), cancelled, reply);
  expect(await getCopilotAction(ctx(), waiting)).toEqual(expect.objectContaining({ status: "cancelled" }));
  await restoreCancelledCopilotActions(ctx(), cancelled, reply);
  const restored = await getCopilotAction(ctx(), waiting);
  expect(restored).toEqual(expect.objectContaining({ status: "pending" }));
  expect(restored).not.toHaveProperty("outcome");
  expect(await getCopilotAction(ctx(), declined)).toEqual(expect.objectContaining({ status: "cancelled" }));
  // One that ran out meanwhile reads as expired, not as waiting.
  await cancelPendingCopilotActions(ctx(), [waiting]);
  await client`UPDATE sre_copilot_actions SET expires_at = now() - interval '1 minute' WHERE id = ${waiting}`;
  await restoreCancelledCopilotActions(ctx(), [waiting], reply);
  expect(await getCopilotAction(ctx(), waiting)).toEqual(expect.objectContaining({ status: "expired" }));
  await client`DELETE FROM sre_copilot_actions`;
});

it("refuses cards that can only fail: extend or end a window that is not running, cancel one that is over", async () => {
  await client`DELETE FROM sre_copilot_actions`;
  const insert = async (startsInMinutes: number, extra = "") => {
    const id = randomUUID();
    await client.unsafe(
      `INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at${extra ? ", cancelled_at" : ""})
       VALUES ($1, $2, $3, 'w', 'project', 'once', 'UTC', '02:00', 30, '2026-12-05', now() + ($4 || ' minutes')::interval, now() + ($4 || ' minutes')::interval + interval '30 minutes'${extra ? ", now()" : ""})`,
      [id, org, project, String(startsInMinutes)],
    );
    return id;
  };
  const scheduled = await insert(60);
  const running = await insert(-10);
  const cancelled = await insert(60, "cancelled");
  await expect(proposeCopilotAction(ctx(), conversation, "extend_maintenance_window", { id: scheduled, byMinutes: 30 })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/Only an active window can be extended; this one is scheduled/) });
  await expect(proposeCopilotAction(ctx(), conversation, "end_maintenance_window", { id: scheduled })).rejects.toMatchObject({ code: "invalid" });
  await expect(proposeCopilotAction(ctx(), conversation, "cancel_maintenance_window", { id: cancelled })).rejects.toMatchObject({ code: "invalid", message: "This window is already over." });
  await expect(proposeCopilotAction(ctx(), conversation, "cancel_maintenance_window", { id: running })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/end it instead/) });
  expect(await proposeCopilotAction(ctx(), conversation, "extend_maintenance_window", { id: running, byMinutes: 30 })).toEqual(expect.objectContaining({ actionId: expect.any(String) }));
  expect(await proposeCopilotAction(ctx(), conversation, "cancel_maintenance_window", { id: scheduled })).toEqual(expect.objectContaining({ actionId: expect.any(String) }));
});

it.each([["acknowledge_incident", {}], ["resolve_incident", { resolutionSummary: "Fixed" }]] as const)("%s: a card that does not say which outage it is about asks for a new one", async (tool, extra) => {
  await client`DELETE FROM sre_copilot_actions`;
  await client`UPDATE sre_incidents SET status = 'triggered', acknowledged_at = NULL, resolved_at = NULL WHERE id = ${incident}`;
  const { actionId } = await proposeCopilotAction(ctx(), conversation, tool, { id: incident, ...extra });
  await client`UPDATE sre_copilot_actions SET args = args - 'opening' WHERE id = ${actionId}`;
  expect(await decideCopilotAction(ctx(), actionId, "confirm")).toMatchObject({ status: "failed", outcome: "This changed. Nothing was done. Ask Copilot again." });
  expect((await client`SELECT status, acknowledged_at FROM sre_incidents WHERE id = ${incident}`)[0]).toEqual({ status: "triggered", acknowledged_at: null });
});

it("resolves only the outage its card was about", async () => {
  await client`DELETE FROM sre_copilot_actions`;
  await client`UPDATE sre_incidents SET status = 'triggered', acknowledged_at = NULL, resolved_at = NULL WHERE id = ${incident}`;
  const card = async () => (await proposeCopilotAction(ctx(), conversation, "resolve_incident", { id: incident, resolutionSummary: "Fixed" })).actionId;
  const old = await card();
  await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${incident}`;
  expect(await decideCopilotAction(ctx(), old, "confirm")).toMatchObject({ status: "failed", outcome: "This changed. Nothing was done. Ask Copilot again." });
  expect(await decideCopilotAction(ctx(), await card(), "confirm")).toMatchObject({ status: "succeeded" });
  expect((await client`SELECT status FROM sre_incidents WHERE id = ${incident}`)[0]).toEqual({ status: "resolved" });
});
