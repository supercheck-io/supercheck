/** @jest-environment node */
// Reporting an incident from the phone, through the real sign-in and permission checks. Needs TEST_DATABASE_URL (`npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import postgres from "postgres";

let mockDatabase: ReturnType<typeof drizzle>;
const mockRequest = { user: "", project: "" };
const mockLimit = jest.fn();
const mockLapsed = jest.fn();
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("next/headers", () => ({ headers: async () => new Headers({ "x-project-id": mockRequest.project }), cookies: async () => ({ get: () => undefined }) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: async () => ({ session: { token: mockRequest.user } }) }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => { throw new Error("no redis"); }), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/lapsed-org-gate", () => ({ lapsedWriteBlock: () => mockLapsed() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreIncidentCreateRateLimit: () => mockLimit() }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => true) }));
jest.mock("@/sre/lib/auto-investigate", () => ({ maybeAutoInvestigateOnOpen: jest.fn(async () => ({ handled: false })) }));
jest.mock("@/sre/lib/triage-skipped", () => ({ recordAutoInvestigationRefused: jest.fn(async () => undefined) }));
jest.mock("@/lib/status-page-incident-core", () => ({ createStatusPageIncident: jest.fn(), findStatusPageTargetError: jest.fn(), notifyLimitFailure: jest.fn() }));

import { GET as whoIsPaged } from "@/app/api/on-call/who-is-paged/route";
import { logAuditEvent } from "@/lib/audit-logger";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { maybeAutoInvestigateOnOpen } from "@/sre/lib/auto-investigate";
import { POST } from "./route";

const APP_ROOT = path.resolve(__dirname, "../../../../..");
const databaseName = `report_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = randomUUID();
const otherOrg = randomUUID();
const project = randomUUID();
const second = randomUUID();
const readOnly = randomUUID();
const unassigned = randomUUID();
const foreign = randomUUID();
const editor = randomUUID();
const colleague = randomUUID();
const viewer = randomUUID();
const service = randomUUID();
const secondService = randomUUID();
const policy = randomUUID();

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
  for (const id of [org, otherOrg]) await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, 'o', ${id}, now())`;
  for (const [id, owner] of [[project, org], [second, org], [readOnly, org], [unassigned, org], [foreign, otherOrg]] as const) await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${owner}, 'p', ${id})`;
  for (const [id, name, role] of [[editor, "Eve", "project_editor"], [colleague, "Cole", "project_editor"], [viewer, "Vic", "project_viewer"]] as const) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${id}@example.test`}, true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${id}, ${role}, now())`;
    await client`INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at) VALUES (${randomUUID()}, ${id}, ${id}, now() + interval '1 day', now(), now())`;
  }
  for (const [id, where, role] of [[editor, project, "project_editor"], [editor, second, "project_editor"], [editor, readOnly, "project_viewer"], [colleague, project, "project_editor"], [viewer, project, "project_viewer"]] as const) {
    await client`INSERT INTO project_members (id, user_id, project_id, role) VALUES (${randomUUID()}, ${id}, ${where}, ${role})`;
  }
  await client`INSERT INTO sre_services (id, organization_id, project_id, name) VALUES (${service}, ${org}, ${project}, 'api'), (${secondService}, ${org}, ${second}, 'api')`;
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${policy}, ${org}, ${project}, 'API', ${JSON.stringify([{ targetType: "user", targetId: colleague, waitMinutes: 5 }])}::text::jsonb, 0)`;
  await client`UPDATE sre_services SET escalation_policy_id = ${policy}, escalation_policy_since = now() - interval '1 hour' WHERE id = ${service}`;
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockLimit.mockResolvedValue({ allowed: true, remaining: 9 });
  mockLapsed.mockResolvedValue(null);
  Object.assign(mockRequest, { user: editor, project });
  await client`DELETE FROM sre_incidents`;
});

async function report(body: Record<string, unknown>, from: Partial<typeof mockRequest> = {}) {
  Object.assign(mockRequest, from);
  const response = await POST(new NextRequest("https://app.example.com/api/sre/incidents", { method: "POST", body: JSON.stringify({ title: "Checkout fails", severity: "sev2", ...body }) }));
  return { status: response.status, body: await response.json() };
}
async function paged(query: string, from: Partial<typeof mockRequest> = {}) {
  Object.assign(mockRequest, from);
  const response = await whoIsPaged(new NextRequest(`https://app.example.com/api/on-call/who-is-paged?${query}`), { params: Promise.resolve({}) });
  return { status: response.status, body: await response.json() };
}
const count = async () => (await client`SELECT count(*)::int AS n FROM sre_incidents`)[0]!.n;
/** Everything a new incident sets off happened this often. */
function expectOpened(times: number) {
  for (const work of [logAuditEvent, notifyIncidentEvent, maybeAutoInvestigateOnOpen]) expect(work).toHaveBeenCalledTimes(times);
}

it("opens the incident in the project of the request, with its service and note", async () => {
  const requestId = randomUUID();
  expect(await report({ requestId, primaryServiceId: service, summary: "Cards are refused" })).toEqual({ status: 201, body: { success: true, incident: { id: requestId, incidentNumber: 1, title: "Checkout fails" } } });
  const [row] = await client`SELECT project_id, severity, primary_service_id, created_by_user_id FROM sre_incidents`;
  expect(row).toEqual({ project_id: project, severity: "sev2", primary_service_id: service, created_by_user_id: editor });
  expectOpened(1);
});

it.each([
  ["a viewer", { user: viewer }],
  ["an editor of other projects, in one they may only view", { project: readOnly }],
  ["an editor in a project they are not in", { project: unassigned }],
  ["a project of another organization", { project: foreign }],
])("refuses %s", async (_, from) => {
  expect((await report({ requestId: randomUUID() }, from)).status).toBe(403);
  expect(await count()).toBe(0);
  expectOpened(0);
});

it("refuses a service of another project", async () => {
  expect((await report({ requestId: randomUUID(), primaryServiceId: secondService })).status).toBe(404);
  expect(await count()).toBe(0);
});

it("answers a repeated send with the incident it opened, whatever has changed since", async () => {
  const requestId = randomUUID();
  const { body } = await report({ requestId });
  await client`UPDATE sre_incidents SET status = 'resolved', resolved_at = now()`;
  mockLimit.mockResolvedValue({ allowed: false, remaining: 0 });
  mockLapsed.mockResolvedValue({ ok: false, code: "subscription_required", error: "Active subscription required." });
  expect(await report({ requestId: requestId.toUpperCase(), title: "Edited", primaryServiceId: secondService })).toEqual({ status: 200, body: { ...body, existing: true } });
  expect(await count()).toBe(1);
  expectOpened(1);
});

it("opens one incident when the same send arrives several times at once", async () => {
  const requestId = randomUUID();
  const answers = await Promise.all(Array.from({ length: 5 }, () => report({ requestId })));
  expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 200, 200, 201]);
  expect(new Set(answers.map(({ body }) => body.incident.id))).toEqual(new Set([requestId]));
  expect(await count()).toBe(1);
  expect((await client`SELECT count(*)::int AS n FROM sre_incident_timeline_events WHERE event_data->>'state' = 'manual_incident_created'`)[0]!.n).toBe(1);
  expectOpened(1);
});

it("never opens a second incident for the id elsewhere, nor says whose it is", async () => {
  const requestId = randomUUID();
  await report({ requestId, title: "Secret title" });
  for (const from of [{ project: second }, { user: colleague, project }]) {
    const answer = await report({ requestId }, from);
    expect(answer.status).toBe(400);
    expect(JSON.stringify(answer.body)).not.toMatch(/Secret title|"id"/);
  }
  expect(await count()).toBe(1);
  expectOpened(1);
});

it("still opens an incident for each send without an id", async () => {
  await report({});
  await report({});
  expect(await count()).toBe(2);
  expect((await report({ requestId: "nope" })).status).toBe(400);
});

it("says who the report would page, only for a service of the project", async () => {
  expect(await paged(`severity=sev2&serviceId=${service}`)).toMatchObject({ status: 200, body: { who: { paged: true, target: "Cole" } } });
  expect((await paged("severity=sev2")).body.who).toEqual({ paged: false, reason: "no_policy" });
  expect((await paged(`severity=sev2&serviceId=${secondService}`)).status).toBe(404);
  expect((await paged(`severity=sev2&serviceId=${service}`, { project: foreign })).status).toBe(403);
});
