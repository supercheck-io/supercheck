/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real Postgres, two real connections.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/job-scheduler", () => ({ deleteScheduledJob: jest.fn() }));
jest.mock("@/lib/monitor-scheduler", () => ({ deleteScheduledMonitor: jest.fn(async () => true), removeScheduledMonitor: jest.fn() }));
jest.mock("./queue", () => ({ triggerDeletion: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
import { requestMonitorDeletion } from "./request";
import { lockStatusPageComponents, reconcileStatusPages } from "@/lib/status-page-reconciliation";
import { createStatusPageIncident, updateStatusPageIncident } from "@/lib/status-page-incident-core";
import { resolveIncident } from "@/lib/sre/incident-lifecycle";
import { processSreBackgroundAlertTriageJob } from "@/sre/lib/background-alert-triage";

const name = `incident_lock_order_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 8, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("SRE incident lock order", () => {
  it("deleting a monitor and posting a public incident for its SRE incident at the same moment do not deadlock", async () => {
    const org = randomUUID();
    const project = randomUUID();
    const user = randomUUID();
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', ${`${user}@example.com`}, true, now(), now())`;
    const [monitor] = await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES (uuidv7(), ${org}, ${project}, 'M', 'http_request', 'https://example.com') RETURNING id`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page.id}, 'C') RETURNING id`;
    await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component.id}, ${monitor.id})`;
    const [alert] = await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at) VALUES (uuidv7(), ${org}, ${project}, ${randomUUID().replaceAll("-", "")}, 'monitor', ${monitor.id}, 'down', now()) RETURNING id`;
    const [incident] = await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title) VALUES (uuidv7(), ${org}, ${project}, 1, 'down') RETURNING id`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (uuidv7(), ${incident.id}, ${alert.id}, 'trigger')`;
    // Widens the window: a component update holds its row lock for a while before the transaction moves on.
    await client.unsafe(`CREATE FUNCTION slow_component_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER slow_component_update BEFORE UPDATE ON status_page_components FOR EACH ROW EXECUTE FUNCTION slow_component_update()`);

    const actor = { userId: user, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };
    // The deletion starts first and sits inside its component update; the post starts while it is there.
    const deletion = requestMonitorDeletion({ id: monitor.id, projectId: project, organizationId: org, userId: user });
    await sleep(250);
    const post = createStatusPageIncident(actor, {
      statusPageId: page.id, name: "Down", status: "investigating", impact: "major", sreIncidentId: incident.id,
      affectedComponentIds: [component.id], componentStatus: "major_outage", deliverNotifications: false,
    });
    const [deleted, posted] = await Promise.allSettled([deletion, post]);

    expect(deleted).toMatchObject({ status: "fulfilled", value: { status: "requested" } });
    // Either order is fine; a deadlock would fail one side with something else.
    expect(posted.status).toBe("fulfilled");
    const result = (posted as PromiseFulfilledResult<Awaited<typeof post>>).value;
    if (!result.success) expect(result.message).toMatch(/resolved/);
    const [row] = await client`SELECT status FROM sre_incidents WHERE id = ${incident.id}`;
    expect(row.status).toBe("resolved");
  }, 60000);

  it("deleting a monitor and resolving a linked public incident at the same moment do not deadlock", async () => {
    const org = randomUUID();
    const project = randomUUID();
    const user = randomUUID();
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', ${`${user}@example.com`}, true, now(), now())`;
    const [monitor] = await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES (uuidv7(), ${org}, ${project}, 'M', 'http_request', 'https://example.com') RETURNING id`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name, status) VALUES (uuidv7(), ${page.id}, 'C', 'major_outage') RETURNING id`;
    await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component.id}, ${monitor.id})`;
    const [alert] = await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at) VALUES (uuidv7(), ${org}, ${project}, ${randomUUID().replaceAll("-", "")}, 'monitor', ${monitor.id}, 'down', now()) RETURNING id`;
    const [incident] = await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title) VALUES (uuidv7(), ${org}, ${project}, 1, 'down') RETURNING id`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (uuidv7(), ${incident.id}, ${alert.id}, 'trigger')`;
    const [publicIncident] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, sre_incident_id) VALUES (uuidv7(), ${page.id}, 'Down', 'investigating', 'major', ${incident.id}) RETURNING id`;
    await client`INSERT INTO incident_components (id, incident_id, component_id, old_status, new_status) VALUES (uuidv7(), ${publicIncident.id}, ${component.id}, 'operational', 'major_outage')`;
    await client`UPDATE sre_incidents SET status_page_incident_id = ${publicIncident.id} WHERE id = ${incident.id}`;
    // Widens the window: the resolve holds the component and the public incident for a while before it reaches the SRE incident.
    await client.unsafe(`DROP TRIGGER IF EXISTS slow_component_update ON status_page_components`);
    await client.unsafe(`CREATE FUNCTION slow_incident_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER slow_incident_update BEFORE UPDATE ON incidents FOR EACH ROW EXECUTE FUNCTION slow_incident_update()`);

    const actor = { userId: user, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };
    const resolve = updateStatusPageIncident(actor, {
      incidentId: publicIncident.id, statusPageId: page.id, status: "resolved", body: "Fixed", deliverNotifications: false, restoreComponentStatus: true,
    });
    await sleep(300);
    const deletion = requestMonitorDeletion({ id: monitor.id, projectId: project, organizationId: org, userId: user });
    const [resolved, deleted] = await Promise.allSettled([resolve, deletion]);

    expect(deleted).toMatchObject({ status: "fulfilled", value: { status: "requested" } });
    expect(resolved).toMatchObject({ status: "fulfilled", value: { success: true } });
    const [row] = await client`SELECT status FROM sre_incidents WHERE id = ${incident.id}`;
    expect(row.status).toBe("resolved");
    const [post] = await client`SELECT status FROM incidents WHERE id = ${publicIncident.id}`;
    expect(post.status).toBe("resolved");
  }, 60000);

  it("deleting a monitor and resolving its certificate incident by hand at the same moment do not deadlock", async () => {
    const [org, project, user] = [randomUUID(), randomUUID(), randomUUID()];
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', ${`${user}@example.com`}, true, now(), now())`;
    const [monitor] = await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES (uuidv7(), ${org}, ${project}, 'M', 'website', 'https://example.com') RETURNING id`;
    // No passing check ends this alert, so the resolve has to.
    const [alert] = await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, dedup_key, source_type, source_id, title, status, fired_at) VALUES (uuidv7(), ${org}, ${project}, ${randomUUID().replaceAll("-", "")}, ${`monitor:${monitor.id}:ssl_expiring`}, 'monitor', ${monitor.id}, 'M: SSL certificate expiring', 'firing', now()) RETURNING id`;
    const [incident] = await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title) VALUES (uuidv7(), ${org}, ${project}, 1, 'cert') RETURNING id`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (uuidv7(), ${incident.id}, ${alert.id}, 'trigger')`;
    // Widens the window: the resolve holds the incident for a while before its transaction moves on.
    await client.unsafe(`CREATE FUNCTION slow_sre_incident_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER slow_sre_incident_update BEFORE UPDATE ON sre_incidents FOR EACH ROW EXECUTE FUNCTION slow_sre_incident_update()`);

    const resolve = resolveIncident({ organizationId: org, projectId: project, userId: user }, incident.id, "Renewed the certificate");
    await sleep(300);
    const deletion = requestMonitorDeletion({ id: monitor.id, projectId: project, organizationId: org, userId: user });
    const [resolved, deleted] = await Promise.allSettled([resolve, deletion]);
    await client.unsafe(`DROP TRIGGER slow_sre_incident_update ON sre_incidents`);

    expect(deleted).toMatchObject({ status: "fulfilled", value: { status: "requested" } });
    expect(resolved).toMatchObject({ status: "fulfilled", value: { ok: true, changed: true } });
    const [row] = await client`SELECT i.status, i.resolution_summary, a.status AS alert_status FROM sre_incidents i, sre_alert_events a WHERE i.id = ${incident.id} AND a.id = ${alert.id}`;
    expect(row).toEqual({ status: "resolved", resolution_summary: "Renewed the certificate", alert_status: "resolved" });
  }, 60000);

  it("deleting a monitor while its first failure is being processed leaves no open incident", async () => {
    const [org, project, user] = [randomUUID(), randomUUID(), randomUUID()];
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', ${`${user}@example.com`}, true, now(), now())`;
    const [monitor] = await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status, alert_config) VALUES (uuidv7(), ${org}, ${project}, 'M', 'http_request', 'https://example.com', 'down', '{"enabled":false,"incidentEnabled":true}') RETURNING id`;
    // Widens the window: the new incident stays uncommitted for a while.
    await client.unsafe(`CREATE FUNCTION slow_sre_incident_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER slow_sre_incident_insert BEFORE INSERT ON sre_incidents FOR EACH ROW EXECUTE FUNCTION slow_sre_incident_insert()`);

    const processed = processSreBackgroundAlertTriageJob({
      sourceFailure: { sourceType: "monitor", sourceId: monitor.id, type: "monitor_failure", message: "down", firedAt: new Date().toISOString() },
    });
    await sleep(300);
    // A check that reports while the incident opens does not wait for it.
    const update = client`UPDATE monitors SET last_check_at = now() WHERE id = ${monitor.id}`.then(() => "updated");
    expect(await Promise.race([update, processed.then(() => "processed")])).toBe("updated");
    const deletion = requestMonitorDeletion({ id: monitor.id, projectId: project, organizationId: org, userId: user });
    const [opened, deleted] = await Promise.allSettled([processed, deletion]);
    await client.unsafe(`DROP TRIGGER slow_sre_incident_insert ON sre_incidents`);

    expect(opened).toMatchObject({ status: "fulfilled", value: { success: true } });
    expect(deleted).toMatchObject({ status: "fulfilled", value: { status: "requested" } });
    const rows = await client`SELECT status, resolution_summary FROM sre_incidents WHERE organization_id = ${org}`;
    expect([...rows]).toEqual([{ status: "resolved", resolution_summary: "Resolved automatically: M was deleted." }]);
  }, 60000);

  it("the reconcile tick and a resolve of another incident on the same components do not deadlock", async () => {
    const org = randomUUID();
    const project = randomUUID();
    const user = randomUUID();
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', ${`${user}@example.com`}, true, now(), now())`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    // The first component was reconciled long ago, the second never: sorting on that column would put the second first.
    const [first] = await client`INSERT INTO status_page_components (id, status_page_id, name, status, last_reconciled_at) VALUES (uuidv7(), ${page.id}, 'first', 'major_outage', now() - interval '1 hour') RETURNING id`;
    const [second] = await client`INSERT INTO status_page_components (id, status_page_id, name, status) VALUES (uuidv7(), ${page.id}, 'second', 'major_outage') RETURNING id`;
    const [maintenance] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until) VALUES (uuidv7(), ${page.id}, 'Maintenance', 'scheduled', 'none', now() - interval '1 hour', now() + interval '1 hour') RETURNING id`;
    await client`INSERT INTO incident_components (id, incident_id, component_id, old_status, new_status) VALUES (uuidv7(), ${maintenance.id}, ${first.id}, 'operational', 'under_maintenance')`;
    const [open] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact) VALUES (uuidv7(), ${page.id}, 'Down', 'investigating', 'major') RETURNING id`;
    for (const component of [first, second]) {
      await client`INSERT INTO incident_components (id, incident_id, component_id, old_status, new_status) VALUES (uuidv7(), ${open.id}, ${component.id}, 'operational', 'major_outage')`;
    }
    // Widens the window: the tick holds its locks for a while after starting the maintenance post.
    await client.unsafe(`DROP TRIGGER IF EXISTS slow_incident_update ON incidents`);
    await client.unsafe(`CREATE OR REPLACE FUNCTION slow_maintenance_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER slow_maintenance_update BEFORE UPDATE ON incidents FOR EACH ROW WHEN (OLD.name = 'Maintenance') EXECUTE FUNCTION slow_maintenance_update()`);

    const actor = { userId: user, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };
    const tick = reconcileStatusPages();
    await sleep(400);
    const resolve = updateStatusPageIncident(actor, {
      incidentId: open.id, statusPageId: page.id, status: "resolved", body: "Fixed", deliverNotifications: false, restoreComponentStatus: true,
    });
    const [ticked, resolved] = await Promise.allSettled([tick, resolve]);
    await client.unsafe(`DROP TRIGGER slow_maintenance_update ON incidents`);

    expect(ticked).toMatchObject({ status: "fulfilled" });
    expect(resolved).toMatchObject({ status: "fulfilled", value: { success: true } });
    const [row] = await client`SELECT status FROM incidents WHERE id = ${open.id}`;
    expect(row.status).toBe("resolved");
  }, 60000);

  it("the reconcile tick opening an automatic incident and a scheduled post on the same page and component do not deadlock", async () => {
    const org = randomUUID();
    const project = randomUUID();
    const user = randomUUID();
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', ${`${user}@example.com`}, true, now(), now())`;
    const [monitor] = await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status, last_check_at) VALUES (uuidv7(), ${org}, ${project}, 'M', 'http_request', 'https://example.com', 'down', now()) RETURNING id`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain, status) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}, 'published') RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name, auto_create_incidents) VALUES (uuidv7(), ${page.id}, 'C', true) RETURNING id`;
    await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component.id}, ${monitor.id})`;
    // Widens the window: the tick's component update holds the component while the post create holds the page.
    await client.unsafe(`DROP TRIGGER IF EXISTS slow_maintenance_update ON incidents`);
    await client.unsafe(`CREATE OR REPLACE FUNCTION slow_component_tick() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER slow_component_tick BEFORE UPDATE ON status_page_components FOR EACH ROW EXECUTE FUNCTION slow_component_tick()`);

    const actor = { userId: user, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };
    const tick = reconcileStatusPages();
    await sleep(300);
    const post = createStatusPageIncident(actor, {
      statusPageId: page.id, name: "Maintenance", status: "scheduled", impact: "none", affectedComponentIds: [component.id],
      componentStatus: "under_maintenance", deliverNotifications: false,
      scheduledFor: new Date(Date.now() + 3600_000), scheduledUntil: new Date(Date.now() + 7200_000),
    });
    const [ticked, posted] = await Promise.allSettled([tick, post]);
    await client.unsafe(`DROP TRIGGER slow_component_tick ON status_page_components`);

    expect(ticked).toMatchObject({ status: "fulfilled" });
    expect(posted).toMatchObject({ status: "fulfilled", value: { success: true } });
    const [auto] = await client`SELECT count(*)::int AS n FROM incidents WHERE status_page_id = ${page.id} AND source_component_id = ${component.id}`;
    expect(auto.n).toBe(1);
  }, 60000);

  it("locks components by id, whatever their reconciliation state", async () => {
    const org = randomUUID();
    const project = randomUUID();
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [recent] = await client`INSERT INTO status_page_components (id, status_page_id, name, last_reconciled_at) VALUES (uuidv7(), ${page.id}, 'recent', now()) RETURNING id`;
    const [old] = await client`INSERT INTO status_page_components (id, status_page_id, name, last_reconciled_at) VALUES (uuidv7(), ${page.id}, 'old', now() - interval '1 hour') RETURNING id`;
    const [never] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page.id}, 'never') RETURNING id`;
    const rows = await mockDatabase.transaction((tx) => lockStatusPageComponents(tx, inArray(schema.statusPageComponents.statusPageId, [page.id])));
    expect(rows.map((row) => row.id)).toEqual([recent.id, old.id, never.id].sort());
  });
});
