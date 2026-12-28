/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { z } from "zod";

// `var`, not `let`: an import below touches `db` while the module graph loads, before a `let` would exist.
var mockDatabase: ReturnType<typeof drizzle> | undefined;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase as ReturnType<typeof drizzle>; } }));

// The MCP server is replaced by one tool, so these tests cover the proposal and confirmation plumbing.
const mockHandler = jest.fn();
let mockScopes: string[] = [];
jest.mock("@/lib/mcp/tools", () => ({
  registerMcpTools: (server: { registerTool: (name: string, config: unknown, handler: unknown) => void }, ctx: { scopes: string[] }) => {
    mockScopes = ctx.scopes;
    server.registerTool("acknowledge_incident", { inputSchema: z.strictObject({ id: z.string().uuid(), opening: z.string().datetime() }) }, mockHandler);
    server.registerTool("resolve_incident", { inputSchema: z.strictObject({ id: z.string().uuid(), resolutionSummary: z.string().max(10) }) }, mockHandler);
  },
}));

import { createSreCopilotActionTools, decideCopilotAction, getCopilotAction, proposeCopilotAction, recentCopilotActionOutcomes } from "./copilot-actions";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `copilot_actions_${randomUUID().replaceAll("-", "")}`;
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
  mockDatabase = drizzle(client);
  await client.unsafe("SET session_replication_role = replica");
  const now = new Date().toISOString();
  for (const [id, slug] of [[org, "o1"], [otherOrg, "o2"]]) await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, ${slug}, ${slug}, ${now})`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', 'p'), (${otherProject}, ${org}, 'q', 'q')`;
  for (const [id, name] of [[alice, "Alice"], [bob, "Bob"], [outsider, "Outsider Secret Name"]]) await client`INSERT INTO "user" (id, name, email) VALUES (${id}, ${name}, ${`${id}@example.com`})`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${alice}, 'project_editor', ${now}), (${randomUUID()}, ${org}, ${bob}, 'project_editor', ${now}), (${randomUUID()}, ${otherOrg}, ${outsider}, 'org_owner', ${now})`;
  await client`INSERT INTO project_members (id, project_id, user_id, role) VALUES (${randomUUID()}, ${project}, ${bob}, 'project_editor')`;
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

beforeEach(async () => {
  mockHandler.mockReset();
  mockHandler.mockResolvedValue({ structuredContent: { incidentNumber: 7, changed: true } });
  await client`DELETE FROM sre_copilot_actions`;
});

it("builds the card from the database and runs nothing until confirmed", async () => {
  const { actionId, preview } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  expect(preview).toEqual(expect.objectContaining({ title: "Acknowledge #7: Checkout slow", confirmLabel: "Acknowledge", href: `/incidents/${incident}` }));
  expect(mockHandler).not.toHaveBeenCalled();
  expect(await getCopilotAction(ctx(), actionId)).toEqual(expect.objectContaining({ status: "pending" }));
});

it("refuses a role that cannot make the change, and offers it no propose tools", async () => {
  await expect(proposeCopilotAction(ctx(alice, "project_viewer"), conversation, "acknowledge_incident", { id: incident })).rejects.toMatchObject({ code: "forbidden" });
  expect(Object.keys(createSreCopilotActionTools(ctx(alice, "project_viewer"), conversation))).toEqual([]);
  expect(Object.keys(createSreCopilotActionTools(ctx(), conversation))).toContain("propose_acknowledge_incident");
});

it("refuses ids outside the project, and never names a person from another organization", async () => {
  await expect(proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: foreignIncident })).rejects.toMatchObject({ code: "not_found" });
  const attempt = proposeCopilotAction(ctx(), conversation, "assign_incident", { id: incident, assigneeUserId: outsider });
  await expect(attempt).rejects.toMatchObject({ code: "not_found" });
  await expect(attempt).rejects.not.toThrow(/Outsider/);
  const { preview } = await proposeCopilotAction(ctx(), conversation, "assign_incident", { id: incident, assigneeUserId: bob });
  expect(preview.effects).toEqual(["Assignee: Bob"]);
});

it("refuses to propose an assignee the confirm step would refuse", async () => {
  // Alice is an editor of the organization but has no role in this project.
  await expect(proposeCopilotAction(ctx(), conversation, "assign_incident", { id: incident, assigneeUserId: alice })).rejects.toMatchObject({
    code: "invalid",
    message: "Assignee must be an editor or admin of this project",
  });
});

it("offers no acknowledge, resolve or assign card for a resolved incident", async () => {
  await client`UPDATE sre_incidents SET status = 'resolved' WHERE id = ${incident}`;
  try {
    const refused = (tool: Parameters<typeof proposeCopilotAction>[2], args: Record<string, unknown>) => expect(proposeCopilotAction(ctx(), conversation, tool, { id: incident, ...args })).rejects;
    await refused("acknowledge_incident", {}).toMatchObject({ code: "invalid", message: "This incident is already resolved." });
    await refused("resolve_incident", { resolutionSummary: "done" }).toMatchObject({ code: "invalid", message: "This incident is already resolved." });
    await refused("assign_incident", { assigneeUserId: bob }).toMatchObject({ code: "invalid", message: expect.stringContaining("Reopen it") });
    expect(await client`SELECT id FROM sre_copilot_actions`).toHaveLength(0);
  } finally {
    await client`UPDATE sre_incidents SET status = 'triggered' WHERE id = ${incident}`;
  }
});

it("confirms once: a second confirm or a parallel click does not run it again", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  const results = await Promise.allSettled([decideCopilotAction(ctx(), actionId, "confirm"), decideCopilotAction(ctx(), actionId, "confirm")]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
  expect(mockHandler).toHaveBeenCalledTimes(1);
  expect(mockHandler).toHaveBeenCalledWith({ id: incident, opening: expect.any(String) });
  expect(mockScopes).toEqual(["mcp:read", "mcp:incidents:write"]);
  expect(await getCopilotAction(ctx(), actionId)).toEqual(expect.objectContaining({ status: "succeeded", outcome: "Acknowledged." }));
  // Only tool, target id and status reach the prompt, never titles that alerts can write.
  expect(await recentCopilotActionOutcomes(conversation, alice)).toEqual([`acknowledge_incident ${incident}: succeeded`]);
});

it("only the proposer, in the same project, can see or decide it", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  expect(await getCopilotAction(ctx(bob), actionId)).toBeNull();
  await expect(decideCopilotAction(ctx(bob), actionId, "confirm")).rejects.toMatchObject({ code: "not_found" });
  await expect(decideCopilotAction(ctx(alice, "project_editor", otherProject), actionId, "confirm")).rejects.toMatchObject({ code: "not_found" });
  expect(mockHandler).not.toHaveBeenCalled();
});

it("does not run an expired proposal", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  await client`UPDATE sre_copilot_actions SET expires_at = now() - interval '1 second' WHERE id = ${actionId}`;
  await expect(decideCopilotAction(ctx(), actionId, "confirm")).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/expired/) });
  expect(mockHandler).not.toHaveBeenCalled();
  expect(await getCopilotAction(ctx(), actionId)).toEqual(expect.objectContaining({ status: "expired" }));
});

it("cancels without running, and a cancelled one cannot be confirmed", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  expect(await decideCopilotAction(ctx(), actionId, "cancel")).toEqual(expect.objectContaining({ status: "cancelled" }));
  await expect(decideCopilotAction(ctx(), actionId, "confirm")).rejects.toMatchObject({ code: "conflict" });
  expect(mockHandler).not.toHaveBeenCalled();
});

it("reports a refused change as failed, with the MCP message", async () => {
  mockHandler.mockResolvedValue({ isError: true, structuredContent: { code: "forbidden", message: "You cannot do this in this project" } });
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  expect(await decideCopilotAction(ctx(), actionId, "confirm")).toEqual(expect.objectContaining({ status: "failed", outcome: "You cannot do this in this project" }));
});

it("answers not found when the chat, and the action with it, is deleted while the action runs", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  mockHandler.mockImplementation(async () => {
    await client`DELETE FROM sre_copilot_actions WHERE id = ${actionId}`;
    return { structuredContent: { changed: true } };
  });
  await expect(decideCopilotAction(ctx(), actionId, "confirm")).rejects.toMatchObject({ code: "not_found" });
});

it("applies the MCP tool's own argument limits before running it", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "resolve_incident", { id: incident, resolutionSummary: "longer than ten characters" });
  expect(await decideCopilotAction(ctx(), actionId, "confirm")).toEqual(expect.objectContaining({ status: "failed" }));
  expect(mockHandler).not.toHaveBeenCalled();
});

it("caps proposals waiting at once, even when proposed in parallel", async () => {
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident })));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
  expect(results.filter((result) => result.status === "rejected")).toEqual(Array(3).fill(expect.objectContaining({ reason: expect.objectContaining({ code: "too_many" }) })));
  // The cap is per project: cards waiting here do not block another project's chat.
  const otherConversation = randomUUID();
  await client`INSERT INTO sre_chat_conversations (id, organization_id, project_id, user_id) VALUES (${otherConversation}, ${org}, ${otherProject}, ${alice})`;
  await expect(proposeCopilotAction(ctx(alice, "project_editor", otherProject), otherConversation, "acknowledge_incident", { id: foreignIncident })).resolves.toEqual(expect.objectContaining({ actionId: expect.any(String) }));
});

it("refuses a resolution summary longer than the card shows", async () => {
  await expect(proposeCopilotAction(ctx(), conversation, "resolve_incident", { id: incident, resolutionSummary: "x".repeat(501) })).rejects.toMatchObject({ code: "invalid" });
});

it("shows a run that never finished as failed after a while", async () => {
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  await client`UPDATE sre_copilot_actions SET status = 'executing', decided_at = now() - interval '10 minutes' WHERE id = ${actionId}`;
  expect(await getCopilotAction(ctx(), actionId)).toEqual(expect.objectContaining({ status: "unknown", outcome: expect.stringMatching(/may or may not have run/) }));
});

it("says that you are still on it, which is an answer", async () => {
  await client`DELETE FROM sre_copilot_actions`;
  const { actionId } = await proposeCopilotAction(ctx(), conversation, "acknowledge_incident", { id: incident });
  mockHandler.mockResolvedValueOnce({ content: [], structuredContent: { incidentNumber: 7, changed: false, stillOnIt: true } });
  expect(await decideCopilotAction(ctx(), actionId, "confirm")).toEqual(expect.objectContaining({ status: "succeeded", outcome: "You are still on it. Nobody is paged again for now." }));
  expect(await recentCopilotActionOutcomes(conversation, alice)).toEqual([`acknowledge_incident ${incident}: succeeded`]);
});

it.each([
  ["acknowledge_incident", {}, {}, "Already acknowledged. Nothing was changed."],
  ["acknowledge_incident", {}, { acknowledgedBy: "Sam" }, "Already acknowledged by Sam. Nothing was changed."],
  ["resolve_incident", { resolutionSummary: "Rolled 42" }, {}, "Already resolved. Nothing was changed, and your summary was not saved."],
] as const)("says when someone else was first: %s", async (tool, extra, answer, outcome) => {
  await client`DELETE FROM sre_copilot_actions`;
  const { actionId } = await proposeCopilotAction(ctx(), conversation, tool, { id: incident, ...extra });
  mockHandler.mockResolvedValueOnce({ content: [], structuredContent: { incidentNumber: 7, changed: false, ...answer } });
  expect(await decideCopilotAction(ctx(), actionId, "confirm")).toEqual(expect.objectContaining({ status: "succeeded", outcome }));
  // The model must not claim that this action did it.
  expect(await recentCopilotActionOutcomes(conversation, alice)).toEqual([`${tool} ${incident}: changed nothing, it was already done`]);
});
