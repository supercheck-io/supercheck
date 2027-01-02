/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => { throw new Error("no redis"); }), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/lib/notification-providers/crypto", () => ({ decryptNotificationProviderConfig: (config: { broken?: boolean }) => { if (config.broken) throw new Error("cannot be read"); return config; } }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn().mockResolvedValue(true), sendToProvider: jest.fn().mockResolvedValue(true), buildIncidentUrl: () => "https://example.test" }));
jest.mock("@/lib/email-service", () => ({ EmailService: class { sendEmail = jest.fn().mockResolvedValue({ success: true }); } }));
jest.mock("@/lib/email-renderer", () => ({ renderIncidentUpdateEmail: jest.fn(async () => ({ subject: "s", html: "h", text: "t" })), renderOnCallNoticeEmail: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => {
  const { checkRolePermissions } = jest.requireActual("@/lib/rbac/permissions");
  return { checkPermissionWithContext: (resource: string, action: string, actor: { project: { userRole: string } }) => checkRolePermissions(actor.project.userRole, { [resource]: [action] }) };
});

import { onCallTick, stopOnCallTimer } from "./engine";
import { incidentPaging, whoIsPagedFor, type OnCallActor } from "./manage";
import { whoIsPaged, whyNotPaged } from "./who-is-paged";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `whopaged_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = randomUUID();
const otherOrg = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const foreignProject = randomUUID();
const sam = randomUUID();
const left = randomUUID();
const service = randomUUID();
const otherService = randomUUID();
const schedule = randomUUID();
const chat = randomUUID();
const off = randomUUID();
const pager = randomUUID();
const monitor = randomUUID();
let number = 0;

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
  for (const [id, owner] of [[project, org], [otherProject, org], [foreignProject, otherOrg]] as const) await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${owner}, 'p', ${id})`;
  for (const [name, id] of [["Sam", sam], ["Left", left]] as const) await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${id}@example.test`}, true, now(), now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${sam}, 'org_admin', now())`;
  await client`INSERT INTO sre_services (id, organization_id, project_id, name) VALUES (${service}, ${org}, ${project}, 'api'), (${otherService}, ${org}, ${otherProject}, 'api')`;
  await client`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id) VALUES (${randomUUID()}, ${service}, 'monitor', ${monitor})`;
  await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${schedule}, ${org}, 'Primary on-call', 'UTC', 'daily', '09:00', '2026-01-01')`;
  await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${sam}, 0)`;
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES
    (${chat}, ${org}, ${project}, 'ops', 'slack', '{}'::jsonb, true), (${off}, ${org}, ${project}, 'muted', 'slack', '{}'::jsonb, false), (${pager}, ${org}, ${project}, 'pd', 'webhook', '{"preset":"pagerduty"}'::jsonb, true)`;
}, 120_000);

afterAll(async () => {
  await stopOnCallTimer();
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  for (const table of ["on_call_deliveries", "on_call_runs", "sre_incidents", "sre_alert_events", "maintenance_windows", "monitors", "notification_policies", "escalation_policies"]) await client.unsafe(`DELETE FROM ${table}`);
  await client`UPDATE organization SET deletion_requested_at = NULL, on_call_page_severities = '{sev1,sev2}'`;
  await client`UPDATE projects SET status = 'active'`;
  await client`UPDATE sre_services SET escalation_policy_since = NULL`;
});

type Kind = "schedule" | "user" | "channel";
async function policy(name: string, steps: Array<[Kind, string]>, inProject = project, owner = org) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${id}, ${owner}, ${inProject}, ${name}, ${JSON.stringify(steps.map(([targetType, targetId]) => ({ targetType, targetId, waitMinutes: 5 })))}::text::jsonb, 0)`;
  return id;
}
const forProject = async (id: string | null, severities: string[] | null = null, inProject = project, owner = org) =>
  void (await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since, page_severities) VALUES (${randomUUID()}, ${owner}, ${inProject}, ${id}, ${id && new Date(Date.now() - 3_600_000).toISOString()}, ${severities})`);
const forService = async (id: string, target = service) => void (await client`UPDATE sre_services SET escalation_policy_id = ${id}, escalation_policy_since = now() - interval '1 hour' WHERE id = ${target}`);

/** Opens the same incident for real, lets the engine page, and says who got the first page. */
async function reallyPaged(severity: string, serviceId: string | null, inProject: string = project, owner: string = org) {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, primary_service_id, created_at)
    VALUES (${id}, ${++number}, ${owner}, ${inProject}, 't', ${severity}, 'triggered', ${serviceId}, now())`;
  await onCallTick();
  // A channel that is off fails when it is sent, and only then is the next step due.
  await onCallTick();
  const [run] = await client`SELECT policy_id FROM on_call_runs WHERE incident_id = ${id}`;
  const [page] = await client`SELECT coalesce(s.name, u.name, n.name) AS name FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id
    LEFT JOIN on_call_schedules s ON s.id = d.schedule_id LEFT JOIN "user" u ON u.id = d.user_id LEFT JOIN notification_providers n ON n.id = d.channel_id
    WHERE r.incident_id = ${id} AND d.kind = 'page' AND d.status = 'sent' ORDER BY d.position, d.id LIMIT 1`;
  return { policyId: run?.policy_id ?? null, target: page?.name ?? null };
}

type Expected = { target: string; policy: string } | { reason: string };
type Case = [string, () => Promise<unknown>, { severity?: "sev1" | "sev2" | "sev3" | "sev4"; service?: string; project?: string; org?: string }, Expected];
const cases: Case[] = [
  ["the project's policy", async () => forProject(await policy("Project", [["schedule", schedule], ["user", sam]])), {}, { target: "Primary on-call", policy: "Project" }],
  ["a service's own policy before the project's", async () => { await forProject(await policy("Project", [["user", sam]])); await forService(await policy("Service", [["channel", chat]])); }, { service }, { target: "ops", policy: "Service" }],
  ["the project's policy for a service without one", async () => forProject(await policy("Project", [["user", sam]])), { service }, { target: "Sam", policy: "Project" }],
  ["a service's policy while the project has none", async () => forService(await policy("Service", [["user", sam]])), { service }, { target: "Sam", policy: "Service" }],
  ["nobody without the service that has the only policy", async () => forService(await policy("Service", [["user", sam]])), {}, { reason: "no_policy" }],
  ["nobody without a policy", async () => {}, {}, { reason: "no_policy" }],
  ["nobody without a policy, though the project chose severities", async () => forProject(null, ["sev2"]), {}, { reason: "no_policy" }],
  ["nobody for a severity outside the default", async () => forProject(await policy("Project", [["user", sam]])), { severity: "sev3" }, { reason: "severity_not_paged" }],
  ["the severities the project chose over the default", async () => forProject(await policy("Project", [["user", sam]]), ["sev3"]), { severity: "sev3" }, { target: "Sam", policy: "Project" }],
  ["nobody for a default severity the project left out", async () => forProject(await policy("Project", [["user", sam]]), ["sev3"]), { severity: "sev2" }, { reason: "severity_not_paged" }],
  ["the project's severities for a service's policy too", async () => { await forProject(null, ["sev4"]); await forService(await policy("Service", [["user", sam]])); }, { service, severity: "sev4" }, { target: "Sam", policy: "Service" }],
  ["nobody for a severity the project left out, with a service's policy", async () => { await forProject(null, ["sev4"]); await forService(await policy("Service", [["user", sam]])); }, { service, severity: "sev1" }, { reason: "severity_not_paged" }],
  ["nobody through the policy of another project", async () => forProject(await policy("Other", [["user", sam]], otherProject), null, otherProject), {}, { reason: "no_policy" }],
  ["nobody through a policy that belongs to another project", async () => forProject(await policy("Other", [["user", sam]], otherProject)), {}, { reason: "no_policy" }],
  ["the project's policy for a service of another project", async () => { await forProject(await policy("Project", [["user", sam]])); await forService(await policy("Other", [["channel", chat]], otherProject), otherService); }, { service: otherService }, { target: "Sam", policy: "Project" }],
  ["nobody in another organization", async () => forProject(await policy("Project", [["user", sam]])), { project: foreignProject, org: otherOrg }, { reason: "no_policy" }],
  ["nobody when the policy was never switched on", async () => { await forProject(await policy("Project", [["user", sam]])); await client`UPDATE notification_policies SET escalation_policy_since = NULL`; }, {}, { reason: "no_policy" }],
  ["nobody while the organization is being deleted", async () => { await forProject(await policy("Project", [["user", sam]])); await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${org}`; }, {}, { reason: "no_policy" }],
  ["nobody in a deleted project", async () => { await forProject(await policy("Project", [["user", sam]])); await client`UPDATE projects SET status = 'deleted' WHERE id = ${project}`; }, {}, { reason: "no_policy" }],
  ["the next step when the first person left", async () => forProject(await policy("Project", [["user", left], ["user", sam]])), {}, { target: "Sam", policy: "Project" }],
  ["nobody when no step reaches anyone", async () => forProject(await policy("Project", [["user", left], ["schedule", randomUUID()], ["channel", off], ["channel", pager]])), {}, { reason: "nobody_reachable" }],
];

it.each(cases)("says the same as real paging: %s", async (_, arrange, input, expected) => {
  await arrange();
  const scope = { organizationId: input.org ?? org, projectId: input.project ?? project };
  const who = await whoIsPaged(scope, input.severity ?? "sev2", input.service);
  expect(who.paged ? { target: who.target, policy: who.policy.name } : { reason: who.reason }).toEqual(expected);
  const real = await reallyPaged(input.severity ?? "sev2", input.service ?? null, scope.projectId, scope.organizationId);
  expect(real).toEqual({
    policyId: who.paged || who.reason === "nobody_reachable" ? who.policy.id : null,
    target: who.paged ? who.target : null,
  });
});

describe("for the app", () => {
  const actor = (role = "project_viewer", projectId = project, organizationId = org): OnCallActor => ({ userId: sam, organizationId, orgPendingDeletion: false, project: { id: projectId, userRole: role } });

  it("finds the service behind a saved monitor, only in the caller's project", async () => {
    await forService(await policy("Service", [["user", sam]]));
    expect(await whoIsPagedFor(actor(), { severity: "sev2", monitorId: monitor })).toMatchObject({ ok: true, who: { paged: true, target: "Sam" } });
    expect(await whoIsPagedFor(actor(), { severity: "sev2", jobId: monitor })).toMatchObject({ ok: true, who: { reason: "no_policy" } });
    expect(await whoIsPagedFor(actor(), { severity: "sev2" })).toMatchObject({ ok: true, who: { reason: "no_policy" } });
    expect(await whoIsPagedFor(actor("project_viewer", otherProject), { severity: "sev2", monitorId: monitor })).toMatchObject({ ok: true, who: { reason: "no_policy" } });
  });

  it("asks for a service directly, and names who is on call on a schedule", async () => {
    await forProject(await policy("Project", [["schedule", schedule]]));
    await forService(await policy("Service", [["user", sam]]));
    expect(await whoIsPagedFor(actor(), { severity: "sev2", serviceId: service })).toEqual({ ok: true, who: { paged: true, policy: { id: expect.any(String), name: "Service" }, target: "Sam" } });
    expect(await whoIsPagedFor(actor(), { severity: "sev2" })).toMatchObject({ ok: true, who: { target: "Primary on-call", person: "Sam" } });
    expect(await whoIsPagedFor(actor(), { severity: "sev2", serviceId: otherService })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("names who is paged next only when asked, past steps that reach nobody new", async () => {
    const id = await policy("Project", [["schedule", schedule], ["user", sam], ["user", left], ["channel", off], ["channel", chat]]);
    await forProject(id);
    const ask = (extra = {}) => whoIsPagedFor(actor(), { severity: "sev2", ...extra });
    const first = { paged: true, policy: { id, name: "Project" }, target: "Primary on-call", person: "Sam" };
    expect(await ask()).toEqual({ ok: true, who: first });
    expect(await ask({ next: "true" })).toEqual({ ok: true, who: { ...first, next: "ops" } });

    // A later channel that cannot be read does not hide who is paged first.
    const broken = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${broken}, ${org}, ${project}, 'broken', 'slack', '{"broken":true}'::jsonb, true)`;
    await client`UPDATE escalation_policies SET steps = jsonb_set(steps, '{4,targetId}', to_jsonb(${broken}::text)) WHERE id = ${id}`;
    expect(await ask({ next: "true" })).toEqual({ ok: true, who: first });

    // "The next person in turn" on the same schedule.
    const ana = randomUUID();
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${ana}, 'Ana', ${`${ana}@example.test`}, true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${ana}, 'org_admin', now())`;
    const turns = randomUUID();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${turns}, ${org}, 'Turns', 'UTC', 'daily', '09:00', '2026-01-01')`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${turns}, ${sam}, 0), (${randomUUID()}, ${turns}, ${ana}, 1)`;
    const step = { targetType: "schedule", targetId: turns, waitMinutes: 5 };
    await client`UPDATE escalation_policies SET steps = ${JSON.stringify([step, { ...step, next: true }])}::text::jsonb WHERE id = ${id}`;
    const turn = await ask({ next: "true" });
    if (!turn.ok || !turn.who.paged) throw new Error("expected someone");
    expect([turn.who.person, turn.who.next].sort()).toEqual(["Ana", "Sam"]);

    await client`UPDATE escalation_policies SET steps = ${JSON.stringify([step])}::text::jsonb WHERE id = ${id}`;
    expect(await ask({ next: "true" })).not.toHaveProperty("who.next");

    // The next one is whoever is on call once the first wait is over, not now.
    const handsOver = randomUUID();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${handsOver}, ${org}, 'Hands over', 'UTC', 'daily', '00:00', '2026-01-01')`;
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${handsOver}, ${sam}, now() - interval '1 hour', now() + interval '10 minutes'), (${randomUUID()}, ${handsOver}, ${ana}, now() + interval '10 minutes', now() + interval '1 day')`;
    const afterWait = (waitMinutes: number) => client`UPDATE escalation_policies SET steps = ${JSON.stringify([{ targetType: "channel", targetId: chat, waitMinutes }, { targetType: "schedule", targetId: handsOver, waitMinutes: 5 }])}::text::jsonb WHERE id = ${id}`;
    await afterWait(5);
    expect(await ask({ next: "true" })).toMatchObject({ who: { target: "ops", next: "Sam" } });
    await afterWait(15);
    expect(await ask({ next: "true" })).toMatchObject({ who: { target: "ops", next: "Ana" } });

    // A step that pages the same person again is not named, but its wait counts too.
    await client`UPDATE escalation_policies SET steps = ${JSON.stringify([{ targetType: "user", targetId: sam, waitMinutes: 6 }, { targetType: "user", targetId: sam, waitMinutes: 6 }, { targetType: "schedule", targetId: handsOver, waitMinutes: 5 }])}::text::jsonb WHERE id = ${id}`;
    expect(await ask({ next: "true" })).toMatchObject({ who: { target: "Sam", next: "Ana" } });
  });

  it("refuses a role that may not see incidents, and bad input", async () => {
    expect(await whoIsPagedFor(actor("nobody"), { severity: "sev2" })).toMatchObject({ ok: false, code: "forbidden" });
    for (const query of [{}, { severity: "sev9" }, { severity: "sev1", monitorId: "x" }, { severity: "sev1", monitorId: monitor, jobId: monitor }, { severity: "sev1", monitorId: monitor, serviceId: service }, { severity: "sev1", projectId: otherProject }, { severity: "sev1", next: "1" }]) {
      expect(await whoIsPagedFor(actor(), query)).toMatchObject({ ok: false, code: "invalid" });
    }
  });
});

describe("why nobody was paged", () => {
  const actor = (role = "project_viewer", projectId = project, organizationId = org): OnCallActor => ({ userId: sam, organizationId, orgPendingDeletion: false, project: { id: projectId, userRole: role } });
  type Opened = { severity?: string; ago?: string; service?: string };
  async function open({ severity = "sev2", ago = "10 minutes", service: serviceId }: Opened = {}) {
    const id = randomUUID();
    await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, primary_service_id, created_at)
      VALUES (${id}, ${++number}, ${org}, ${project}, 't', ${severity}, 'triggered', ${serviceId ?? null}, now() - ${ago}::interval)`;
    return id;
  }
  /** What happens to the incident, that long after it opened. */
  const acknowledge = (after: string) => (id: string) => client`UPDATE sre_incidents SET acknowledged_at = created_at + ${after}::interval WHERE id = ${id}`;
  const resolve = (after: string) => (id: string) => client`UPDATE sre_incidents SET status = 'resolved', resolved_at = created_at + ${after}::interval WHERE id = ${id}`;
  const lower = (after: string) => (id: string) => client`UPDATE sre_incidents SET severity = 'sev2', renotify_stopped_at = created_at + ${after}::interval WHERE id = ${id}`;
  const watched = async (severities?: string[]) => forProject(await policy("Production", [["user", sam]]), severities ?? null);
  const why = async (id: string) => {
    const result = await incidentPaging(actor(), id);
    if (!result.ok) throw new Error(result.error);
    return result;
  };
  const tick = async () => { await onCallTick(); await onCallTick(); };
  const runs = async (id: string) => (await client`SELECT 1 FROM on_call_runs WHERE incident_id = ${id}`).length;

  type Reason = [string, () => Promise<unknown>, Opened, ((id: string) => Promise<unknown>) | null, object];
  const reasons: Reason[] = [
    ["no policy covers it", async () => forService(await policy("Service", [["user", sam]])), {}, null, { reason: "no_policy" }],
    ["the only policy was never switched on", async () => { await watched(); await client`UPDATE notification_policies SET escalation_policy_since = NULL`; }, {}, null, { reason: "no_policy" }],
    ["it opened before the policy", watched, { ago: "2 hours" }, null, { reason: "opened_before_policy", policy: { id: expect.any(String), name: "Production" } }],
    ["its severity is not paged", watched, { severity: "sev3" }, null, { reason: "severity_not_paged", severity: "sev3" }],
    ["it was acknowledged before the first page", watched, {}, acknowledge("5 seconds"), { reason: "acknowledged" }],
    ["it was resolved before the first page", watched, {}, resolve("5 seconds"), { reason: "resolved" }],
    ["it was acknowledged and then resolved", watched, {}, async (id) => { await acknowledge("5 seconds")(id); await resolve("5 minutes")(id); }, { reason: "acknowledged" }],
    ["its severity was lowered before the first page", watched, { severity: "sev1" }, lower("5 seconds"), { reason: "severity_lowered" }],
    ["it is too old", async () => { await watched(); await client`UPDATE notification_policies SET escalation_policy_since = now() - interval '9 days'`; }, { ago: "3 days" }, null, { reason: "too_old" }],
    // Acknowledged long after a page would have gone out: that is not why.
    ["no policy covers it, acknowledged later", async () => forService(await policy("Service", [["user", sam]])), {}, acknowledge("5 minutes"), { reason: "no_policy" }],
    ["its severity is not paged, resolved later", watched, { severity: "sev3" }, resolve("5 minutes"), { reason: "severity_not_paged", severity: "sev3" }],
    ["the settings changed after it was acknowledged", async () => watched(["sev2", "sev3"]), { severity: "sev3" }, acknowledge("5 minutes"), { reason: "acknowledged" }],
    ["the policy came after it was resolved", async () => { await watched(); await client`UPDATE notification_policies SET escalation_policy_since = now()`; }, {}, resolve("5 minutes"), { reason: "resolved" }],
    ["its severity was lowered later, to one that is not paged", async () => watched(["sev1"]), { severity: "sev1" }, lower("5 minutes"), { reason: "severity_lowered" }],
    ["the settings changed after it was acknowledged at once", async () => watched(["sev1"]), {}, acknowledge("5 seconds"), { reason: "acknowledged" }],
  ];

  it.each(reasons)("says so when %s", async (_, arrange, opened, then, expected) => {
    await arrange();
    const id = await open(opened);
    await then?.(id);
    await tick();
    expect(await runs(id)).toBe(0);
    expect(await why(id)).toEqual({ ok: true, paging: null, notPaged: expected });
  });

  it("says nothing in an organization that does not use on-call", async () => {
    const id = await open();
    await client`UPDATE sre_incidents SET organization_id = ${otherOrg}, project_id = ${foreignProject} WHERE id = ${id}`;
    expect(await incidentPaging(actor("org_admin", foreignProject, otherOrg), id)).toEqual({ ok: true, paging: null, notPaged: null });
  });

  it("says nothing while the page is about to go out, and once it did", async () => {
    await watched();
    const id = await open();
    expect(await why(id)).toEqual({ ok: true, paging: null, notPaged: null });
    await tick();
    expect(await why(id)).toMatchObject({ paging: { status: "paging", position: 1 }, notPaged: null });
    await acknowledge("9 minutes")(id);
    await tick();
    expect(await why(id)).toMatchObject({ paging: { status: "acknowledged" }, notPaged: null });
    // Old pages are deleted: that nothing is left of them does not mean nobody was paged.
    await client`DELETE FROM on_call_deliveries`;
    expect(await why(id)).toMatchObject({ paging: { pages: [] }, notPaged: null });
  });

  it("does not count the question if someone is still working on it as a page", async () => {
    await watched();
    await client`UPDATE escalation_policies SET ask_again_minutes = 30`;
    const id = await open();
    await acknowledge("5 seconds")(id);
    await tick();
    expect(await runs(id)).toBe(1);
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, run_id, user_id, kind, method, status) SELECT ${randomUUID()}, ${org}, ${project}, r.id, ${sam}, 'test', 'email', 'sent' FROM on_call_runs r`;
    expect(await why(id)).toMatchObject({ paging: { status: "acknowledged" }, notPaged: { reason: "acknowledged" } });
  });

  it("counts from when the incident was reopened", async () => {
    await watched();
    const id = await open({ ago: "2 hours" });
    await client`UPDATE sre_incidents SET reopened_at = now() - interval '10 minutes', acknowledged_at = now() - interval '9 minutes 50 seconds' WHERE id = ${id}`;
    await tick();
    expect(await why(id)).toMatchObject({ paging: null, notPaged: { reason: "acknowledged" } });
  });

  it("says why nobody was paged again after it was reopened", async () => {
    await watched();
    const id = await open();
    await tick();
    await client`UPDATE sre_incidents SET reopened_at = now(), severity = 'sev3' WHERE id = ${id}`;
    await tick();
    expect(await why(id)).toMatchObject({ paging: { pages: [{ status: "sent" }] }, notPaged: { reason: "severity_not_paged", severity: "sev3", reopened: true } });
  });

  it("says nothing when a run started after the caller looked for one", async () => {
    await watched();
    const id = await open();
    await tick();
    await acknowledge("5 seconds")(id);
    expect(await whyNotPaged(id)).toBeNull();
  });

  it("says that no step reached anyone, but not when one did", async () => {
    await forProject(await policy("Production", [["user", left], ["channel", off]]));
    const id = await open();
    await tick();
    await tick();
    expect(await why(id)).toMatchObject({ paging: { status: "exhausted" }, notPaged: { reason: "nobody_reachable", policy: { name: "Production" } } });
    await client`DELETE FROM escalation_policies`;
    expect(await why(id)).toMatchObject({ notPaged: { reason: "nobody_reachable", policy: null } });
    // Someone was paged by hand, and that page is deleted by now.
    const passed = randomUUID();
    await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, actor_type, event_data) VALUES (${passed}, ${id}, 'notification', 'user', '{"kind":"on_call","state":"passed"}'::jsonb)`;
    expect(await why(id)).toMatchObject({ notPaged: null });
    await client`DELETE FROM sre_incident_timeline_events WHERE id = ${passed}`;
    // The first page is deleted by now, so what became of it is not known.
    await client`DELETE FROM on_call_deliveries WHERE position = 0`;
    expect(await why(id)).toMatchObject({ notPaged: null });
    await client`UPDATE on_call_deliveries SET position = 0, status = 'sent' WHERE kind = 'page'`;
    expect(await why(id)).toMatchObject({ notPaged: null });
  });

  async function failingMonitor(id: string) {
    const alert = randomUUID();
    await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${monitor}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'down')`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${alert}, ${org}, ${project}, 'monitor', ${monitor}, 'sev2', 'a', 'firing', ${alert}, ${alert}, now())`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${alert}, 'trigger')`;
  }

  it.each([
    ["maintenance", () => client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (${randomUUID()}, ${org}, ${project}, 'w', 'project', 'once', 'UTC', '00:00', 60, '2026-01-01', now() - interval '1 hour', now() + interval '1 hour')`],
    ["checks_off", () => client`UPDATE monitors SET enabled = false`],
  ])("says that the page waits: %s", async (reason, hold) => {
    await watched();
    const id = await open();
    await failingMonitor(id);
    await hold();
    await tick();
    expect(await why(id)).toMatchObject({ paging: { status: "paging", position: 0, pages: [] }, notPaged: { reason } });
    await acknowledge("9 minutes")(id);
    expect(await why(id)).toMatchObject({ paging: { status: "paging" }, notPaged: { reason: "acknowledged" } });
    await tick();
    expect(await why(id)).toMatchObject({ paging: { status: "acknowledged" }, notPaged: { reason: "acknowledged" } });
    // Someone passed it on during the hold, and that page is deleted by now.
    await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, actor_type, event_data) VALUES (${randomUUID()}, ${id}, 'notification', 'user', '{"kind":"on_call","state":"passed"}'::jsonb)`;
    expect(await why(id)).toMatchObject({ notPaged: null });
  });

  it("tells nothing to someone who may not see incidents, or from another project or organization", async () => {
    const id = await open();
    expect(await incidentPaging(actor("nobody"), id)).toEqual({ ok: false, code: "forbidden", error: expect.any(String) });
    expect(await incidentPaging(actor("project_viewer", otherProject), id)).toEqual({ ok: false, code: "not_found", error: expect.any(String) });
    expect(await incidentPaging(actor("org_admin", project, otherOrg), id)).toEqual({ ok: false, code: "not_found", error: expect.any(String) });
  });
});
