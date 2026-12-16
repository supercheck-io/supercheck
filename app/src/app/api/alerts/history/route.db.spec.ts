/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Alert history outlives a deleted monitor or job, stays in its project, and is
// removed with the project or organization.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let ctx: { userId: string; organizationId: string; isCliAuth: boolean; project: { id: string } };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ctx),
  isAuthError: () => false,
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/sre/lib/background-alert-triage-queue", () => ({ enqueueSreAlertTriageJob: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreAlertHistoryWriteRateLimit: jest.fn(async () => ({ allowed: true })) }));
import { GET, POST } from "./route";

const name = `alert_history_keep_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

async function seed() {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [monitor] = await mockDatabase.insert(schema.monitors).values({ organizationId: org.id, projectId: project.id, name: "API", type: "http_request", target: "https://example.test" }).returning();
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: org.id, projectId: project.id, name: "Nightly" }).returning();
  const insert = (over: Record<string, unknown>) =>
    mockDatabase.insert(schema.alertHistory).values({ projectId: project.id, message: "m", type: "monitor_failure", target: "API", targetType: "monitor", provider: "email", status: "sent", ...over } as never).returning();
  const [monitorAlert] = await insert({ monitorId: monitor.id, sentAt: new Date(Date.now() - 2000) });
  const [jobAlert] = await insert({ jobId: job.id, type: "job_failed", target: "Nightly", targetType: "job", sentAt: new Date(Date.now() - 1000) });
  return { orgId: org.id, projectId: project.id, monitorId: monitor.id, jobId: job.id, monitorAlert, jobAlert, insert };
}

type Row = { id: string; targetName: string; targetId: string; targetDeleted: boolean };
async function history(orgId: string, projectId: string): Promise<Row[]> {
  ctx = { userId: randomUUID(), organizationId: orgId, isCliAuth: false, project: { id: projectId } };
  return (await GET(new NextRequest("http://localhost/api/alerts/history"))).json();
}

describe("alert history of a deleted target", () => {
  it("keeps the alerts of a deleted monitor and job in the same project, flagged as deleted", async () => {
    const t = await seed();
    expect((await history(t.orgId, t.projectId)).map((r) => [r.targetName, r.targetDeleted])).toEqual([["Nightly", false], ["API", false]]);

    await mockDatabase.delete(schema.monitors).where(eq(schema.monitors.id, t.monitorId));
    await mockDatabase.delete(schema.jobs).where(eq(schema.jobs.id, t.jobId));
    const after = await history(t.orgId, t.projectId);
    expect(after.map((r) => [r.id, r.targetName, r.targetId, r.targetDeleted])).toEqual([
      [t.jobAlert.id, "Nightly", "", true],
      [t.monitorAlert.id, "API", "", true],
    ]);
  });

  it("shows a target that is still being deleted as deleted", async () => {
    const t = await seed();
    await client`UPDATE monitors SET deleting_at = now() WHERE id = ${t.monitorId}`;
    const rows = await history(t.orgId, t.projectId);
    expect(rows.find((r) => r.id === t.monitorAlert.id)).toMatchObject({ targetDeleted: true, targetId: "" });
    expect(rows.find((r) => r.id === t.jobAlert.id)).toMatchObject({ targetDeleted: false, targetId: t.jobId });
  });

  it("never shows them to another project or organization, even for the same alert ids", async () => {
    const a = await seed();
    const b = await seed();
    await mockDatabase.delete(schema.monitors).where(eq(schema.monitors.id, a.monitorId));
    expect((await history(b.orgId, b.projectId)).map((r) => r.id).sort()).toEqual([b.monitorAlert.id, b.jobAlert.id].sort());
    // A project that is not in the caller's organization yields nothing.
    expect(await history(b.orgId, a.projectId)).toEqual([]);
    expect(await history(a.orgId, b.projectId)).toEqual([]);
  });

  it("names a channel only when it belongs to the caller's project", async () => {
    const a = await seed();
    const b = await seed();
    const channel = (orgId: string, projectId: string, type: string) =>
      mockDatabase.insert(schema.notificationProviders).values({ organizationId: orgId, projectId, name: "Channel", type, config: {} } as never).returning();
    const [own] = await channel(b.orgId, b.projectId, "webhook");
    const [foreign] = await channel(a.orgId, a.projectId, "slack");
    const [ownRow] = await b.insert({ monitorId: b.monitorId, provider: own.id });
    const [foreignRow] = await b.insert({ monitorId: b.monitorId, provider: foreign.id });
    const rows = (await history(b.orgId, b.projectId)) as unknown as Array<{ id: string; notificationProvider: string }>;
    expect(rows.find((r) => r.id === ownRow.id)?.notificationProvider).toBe("webhook");
    // Another organization's or project's channel is never resolved: it reads like a deleted one.
    expect(rows.find((r) => r.id === foreignRow.id)?.notificationProvider).toBe("Deleted channel");
    const [sibling] = await mockDatabase.insert(schema.projects).values({ organizationId: b.orgId, name: "Sibling" }).returning();
    const [siblingChannel] = await channel(b.orgId, sibling.id, "teams");
    const [siblingRow] = await b.insert({ monitorId: b.monitorId, provider: siblingChannel.id });
    expect((await history(b.orgId, b.projectId) as unknown as typeof rows).find((r) => r.id === siblingRow.id)?.notificationProvider).toBe("Deleted channel");
  });

  it("records an alert only against one of the caller's project channels, stored by its canonical id", async () => {
    const a = await seed();
    const b = await seed();
    const channel = (orgId: string, projectId: string) =>
      mockDatabase.insert(schema.notificationProviders).values({ organizationId: orgId, projectId, name: "Channel", type: "webhook", config: {} } as never).returning();
    const [own] = await channel(b.orgId, b.projectId);
    const [foreign] = await channel(a.orgId, a.projectId);
    const [sibling] = await mockDatabase.insert(schema.projects).values({ organizationId: b.orgId, name: "Sibling" }).returning();
    const [siblingChannel] = await channel(b.orgId, sibling.id);
    ctx = { userId: randomUUID(), organizationId: b.orgId, isCliAuth: true, project: { id: b.projectId } };
    const post = (provider: string) =>
      POST(new NextRequest("http://localhost/api/alerts/history", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "monitor_failure", message: "down", target: "API", targetType: "monitor", monitorId: b.monitorId, provider, status: "sent" }),
      }));
    expect((await post(foreign.id)).status).toBe(404);
    expect((await post(siblingChannel.id)).status).toBe(404);
    const created = await post(own.id.toUpperCase());
    expect(created.status).toBe(200);
    expect((await created.json()).provider).toBe(own.id);
  });

  it("deleting the project removes its alert history, including rows of already deleted targets", async () => {
    const a = await seed();
    const b = await seed();
    await mockDatabase.delete(schema.monitors).where(eq(schema.monitors.id, a.monitorId));
    await mockDatabase.delete(schema.projects).where(eq(schema.projects.id, a.projectId));
    expect(await client`SELECT 1 FROM alert_history WHERE project_id = ${a.projectId}`).toHaveLength(0);
    expect(await client`SELECT 1 FROM alert_history WHERE project_id = ${b.projectId}`).toHaveLength(2);
  });

  it("allows many detached rows with the same claim key, and a live monitor still cannot claim twice", async () => {
    const t = await seed();
    const outageKey = randomUUID();
    const claim = (monitorId: string) => t.insert({ monitorId, outageKey, alertOrdinal: 0, provider: "p1", status: "pending" });
    await claim(t.monitorId);
    await expect(claim(t.monitorId)).rejects.toMatchObject({ cause: { code: "23505" } });
    await mockDatabase.delete(schema.monitors).where(eq(schema.monitors.id, t.monitorId));
    const [{ n }] = await client`SELECT count(*)::int AS n FROM alert_history WHERE outage_key = ${outageKey} AND monitor_id IS NULL`;
    expect(n).toBe(1);
    // Another monitor with a detached row of the same key does not collide with it either.
    const [other] = await mockDatabase.insert(schema.monitors).values({ organizationId: t.orgId, projectId: t.projectId, name: "B", type: "http_request", target: "https://example.test" }).returning();
    await claim(other.id);
    await mockDatabase.delete(schema.monitors).where(eq(schema.monitors.id, other.id));
    expect((await client`SELECT 1 FROM alert_history WHERE outage_key = ${outageKey} AND monitor_id IS NULL`)).toHaveLength(2);
  });

  it("fills project_id for an insert from a build that does not send it, and rejects a row with no owner", async () => {
    const t = await seed();
    const [row] = await client`INSERT INTO alert_history (id, monitor_id, type, message, target, target_type, provider, status) VALUES (uuidv7(), ${t.monitorId}, 'monitor_failure', 'm', 'API', 'monitor', 'email', 'sent') RETURNING project_id`;
    expect(row.project_id).toBe(t.projectId);
    // A supplied project that is not the monitor's is overridden, so an alert never lands in another project.
    const other = await seed();
    const [forced] = await client`INSERT INTO alert_history (id, monitor_id, project_id, type, message, target, target_type, provider, status) VALUES (uuidv7(), ${t.monitorId}, ${other.projectId}, 'monitor_failure', 'm', 'API', 'monitor', 'email', 'sent') RETURNING project_id`;
    expect(forced.project_id).toBe(t.projectId);
    await expect(client`INSERT INTO alert_history (id, type, message, target, target_type, provider, status) VALUES (uuidv7(), 'monitor_failure', 'm', 'API', 'monitor', 'email', 'sent')`).rejects.toMatchObject({ code: "23502" });
  });

  it("links a failure to an incident opened over an hour after the check ran, once the alert was sent late", async () => {
    const t = await seed();
    const hour = 3_600_000;
    const now = Date.now();
    // The check ran 2 h ago; a queue backlog sent the alert and opened the incident just now.
    const [late] = await t.insert({ monitorId: t.monitorId, observedAt: new Date(now - 2 * hour), sentAt: new Date(now - 1000) });
    const [event] = await mockDatabase.insert(schema.sreAlertEvents).values({ organizationId: t.orgId, projectId: t.projectId, fingerprintHash: "f".repeat(64), dedupKey: `monitor:${t.monitorId}:monitor_failure`, sourceType: "monitor", sourceId: t.monitorId, title: "API down", firedAt: new Date(now) }).returning();
    const [incident] = await mockDatabase.insert(schema.sreIncidents).values({ organizationId: t.orgId, projectId: t.projectId, incidentNumber: 1, title: "API down", createdAt: new Date(now) }).returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: event.id });
    const rows = (await history(t.orgId, t.projectId)) as unknown as Array<{ id: string; incident: { id: string } | null }>;
    expect(rows.find((row) => row.id === late.id)?.incident?.id).toBe(incident.id);
  });
});
