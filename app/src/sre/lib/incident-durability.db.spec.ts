/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/sre-daily-token-limit", () => ({ sreDailyTokenLimitResponse: jest.fn(async () => null) }));
jest.mock("@/lib/ai/ai-provider", () => ({ validateAIConfiguration: jest.fn() }));
jest.mock("@/sre/lib/triage-runner", () => ({ startSreIncidentTriage: jest.fn(), completeSreIncidentTriage: jest.fn(async () => undefined) }));
jest.mock("@/sre/lib/background-alert-triage-queue", () => ({ enqueueSreAlertTriageJob: jest.fn(async () => ({})) }));

import { requeueMissedAlerts } from "./incident-sweep";
import { processSreBackgroundAlertTriageJob } from "./background-alert-triage";
import { enqueueSreAlertTriageJob } from "@/sre/lib/background-alert-triage-queue";

const execFileAsync = promisify(execFile);
const dbName = `incident_durability_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const enqueueMock = enqueueSreAlertTriageJob as jest.Mock;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is required for DB-backed specs");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

let orgId: string;
let projectId: string;
let monitorId: string;

beforeEach(async () => {
  jest.clearAllMocks();
  await client`TRUNCATE organization CASCADE`;
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  orgId = org.id;
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: orgId, name: "P" }).returning();
  projectId = project.id;
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: orgId, projectId, name: "API", type: "http_request", target: "https://example.com", status: "down" })
    .returning();
  monitorId = monitor.id;
});

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

async function alert(sentMinutesAgo: number, type = "monitor_failure") {
  const [row] = await mockDatabase
    .insert(schema.alertHistory)
    .values({ projectId, message: "down", type: type as never, target: "API", targetType: "monitor", monitorId, provider: "slack", status: "sent", sentAt: minutesAgo(sentMinutesAgo) })
    .returning();
  return row.id;
}

const incidents = () => mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.organizationId, orgId));

describe("requeueMissedAlerts", () => {
  it("re-enqueues a missed alert, and again on the next tick until an incident exists", async () => {
    const id = await alert(30);
    expect(await requeueMissedAlerts()).toBe(1);
    expect(await requeueMissedAlerts()).toBe(1);
    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(enqueueMock).toHaveBeenCalledWith({ alertHistoryId: id });

    // The processor (what the queued job runs) opens the incident, after which the sweep leaves the row alone.
    await processSreBackgroundAlertTriageJob({ alertHistoryId: id });
    expect(await incidents()).toHaveLength(1);
    enqueueMock.mockClear();
    expect(await requeueMissedAlerts()).toBe(0);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it("leaves a late failure alone once the source's incident was resolved after it fired", async () => {
    // The processor answers resolved_incident for such a row and writes nothing, so it must not be requeued every tick.
    await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(20) });
    const [incident] = await incidents();
    await mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: minutesAgo(1) }).where(eq(schema.sreIncidents.id, incident.id));
    const late = await alert(5);
    expect(await processSreBackgroundAlertTriageJob({ alertHistoryId: late })).toMatchObject({ skipped: true, reason: "resolved_incident" });
    enqueueMock.mockClear();
    expect(await requeueMissedAlerts()).toBe(0);
    // An SSL notice has its own incident, so a resolved failure incident does not cover it.
    await alert(5, "ssl_expiring");
    expect(await requeueMissedAlerts()).toBe(1);
    // Had the incident been resolved before that failure fired, it is new and still picked up.
    await mockDatabase.update(schema.sreIncidents).set({ resolvedAt: minutesAgo(10) }).where(eq(schema.sreIncidents.id, incident.id));
    expect(await requeueMissedAlerts()).toBe(2);
  });

  it("reads the incidents of a project once, not again for each source that alerted", async () => {
    // 40 monitors that alerted, in a busy project with 1,600 older incidents of theirs, next to 200 quiet projects.
    await client`INSERT INTO organization (id, name, created_at) SELECT uuidv7(), 'Quiet ' || g, now() FROM generate_series(1, 200) g`;
    await client`INSERT INTO projects (id, organization_id, name) SELECT uuidv7(), id, 'Quiet' FROM organization WHERE id <> ${orgId}`;
    await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status)
      SELECT uuidv7(), p.organization_id, p.id, 'M' || g, 'http_request', 'https://example.com', 'down'
      FROM projects p, generate_series(1, 39) g WHERE p.id = ${projectId} OR g = 1`;
    await client`INSERT INTO alert_history (id, project_id, message, type, target, target_type, monitor_id, provider, status, sent_at)
      SELECT uuidv7(), project_id, 'down', 'monitor_failure', 'API', 'monitor', id, 'slack', 'sent', now() - interval '30 minutes'
      FROM monitors WHERE project_id = ${projectId}`;
    await client`CREATE TABLE old_incident AS
      SELECT uuidv7() AS incident_id, uuidv7() AS alert_id, m.id AS monitor_id, m.organization_id, m.project_id, row_number() OVER () AS n
      FROM monitors m, generate_series(1, 40) g WHERE m.project_id = ${projectId} OR g <= 8`;
    await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, created_at, last_alert_at, resolved_at)
      SELECT incident_id, organization_id, project_id, n, 'Down', 'sev2', 'resolved', now() - interval '9 days', now() - interval '9 days', now() - interval '8 days' FROM old_incident`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at)
      SELECT alert_id, organization_id, project_id, 'f' || n, 'monitor', monitor_id, 'Down', now() - interval '9 days' FROM old_incident`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id) SELECT uuidv7(), incident_id, alert_id FROM old_incident`;
    await client`ANALYZE`;
    const execute = jest.spyOn(mockDatabase, "execute");
    expect(await requeueMissedAlerts()).toBeGreaterThan(0);
    const query = execute.mock.calls[0][0];
    execute.mockRestore();
    const { sql: text, params } = new PgDialect().sqlToQuery(query as never);
    const [{ "QUERY PLAN": plan }] = await client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params as never[]);
    // About 10,000 pages. Read once per source it was more than 380,000, on every sweep while the alerts were recent.
    expect(plan[0].Plan["Shared Hit Blocks"] + plan[0].Plan["Shared Read Blocks"]).toBeLessThan(40_000);
    await client`DROP TABLE old_incident`;
  });

  it("compares incident coverage on the alert's own time, so a job row sent after its run is not requeued", async () => {
    const [job] = await mockDatabase
      .insert(schema.jobs)
      .values({ organizationId: orgId, projectId, name: "Nightly", cronSchedule: null, status: "failed" } as never)
      .returning();
    // The run failed 31 minutes ago; its alert went out a minute later.
    const [row] = await mockDatabase
      .insert(schema.alertHistory)
      .values({ projectId, message: "failed", type: "job_failed", target: "Nightly", targetType: "job", jobId: job.id, provider: "slack", status: "sent", sentAt: minutesAgo(30), observedAt: minutesAgo(31) })
      .returning();
    await processSreBackgroundAlertTriageJob({ alertHistoryId: row.id });
    const [incident] = await incidents();
    expect(incident.status).not.toBe("resolved");
    enqueueMock.mockClear();
    expect(await requeueMissedAlerts()).toBe(0);
    // Resolved between the run and the send: the processor would skip it as resolved, so it is not requeued either.
    await mockDatabase
      .update(schema.sreIncidents)
      .set({ status: "resolved", resolvedAt: new Date(Date.now() - 30.5 * 60_000), lastAlertAt: minutesAgo(31) })
      .where(eq(schema.sreIncidents.id, incident.id));
    expect(await requeueMissedAlerts()).toBe(0);
  });

  it("leaves a late SSL notice alone once its own incident was resolved after it fired", async () => {
    await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(20, "ssl_expiring") });
    const [incident] = await incidents();
    await mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: minutesAgo(1) }).where(eq(schema.sreIncidents.id, incident.id));
    const late = await alert(5, "ssl_expiring");
    expect(await processSreBackgroundAlertTriageJob({ alertHistoryId: late })).toMatchObject({ skipped: true, reason: "resolved_incident" });
    enqueueMock.mockClear();
    expect(await requeueMissedAlerts()).toBe(0);
  });

  it("still picks up a failure when only the source's SSL incident was resolved after it fired", async () => {
    // The processor keys an incident by alert type, so a resolved SSL incident never absorbs a failure.
    await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(20, "ssl_expiring") });
    const [incident] = await incidents();
    await mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: minutesAgo(1) }).where(eq(schema.sreIncidents.id, incident.id));
    enqueueMock.mockClear();
    await alert(5);
    expect(await requeueMissedAlerts()).toBe(1);
  });

  it("picks up a missed alert once the one-minute grace has passed", async () => {
    await alert(1.5);
    expect(await requeueMissedAlerts()).toBe(1);
  });

  it("skips alerts inside the grace period, outside the window, recoveries, and other types", async () => {
    await alert(0.5);
    await alert(180);
    await alert(30, "monitor_recovery");
    await alert(30, "ssl_renewed");
    expect(await requeueMissedAlerts()).toBe(0);
  });

  it("leaves an alert alone when a maintenance window added later covers it, but not one from before the window", async () => {
    const covered = await alert(20);
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (uuidv7(), ${orgId}, ${projectId}, 'Deploy', 'project', 'once', 'UTC', '00:00', 60, '2026-01-01', ${minutesAgo(25).toISOString()}::timestamptz, now() + interval '10 minutes')`;
    // The processor writes nothing for it, so requeueing would repeat on every tick until the alert ages out.
    expect(await processSreBackgroundAlertTriageJob({ alertHistoryId: covered })).toMatchObject({ skipped: true, reason: "in_maintenance" });
    expect(await requeueMissedAlerts()).toBe(0);
    const before = await alert(30);
    expect(await requeueMissedAlerts()).toBe(1);
    expect(enqueueMock).toHaveBeenLastCalledWith({ alertHistoryId: before });
  });

  it("judges maintenance on the check's own time, not the later send time", async () => {
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (uuidv7(), ${orgId}, ${projectId}, 'Deploy', 'project', 'once', 'UTC', '00:00', 60, '2026-01-01', ${minutesAgo(21).toISOString()}::timestamptz, now() + interval '10 minutes')`;
    const id = await alert(20);
    await mockDatabase.update(schema.alertHistory).set({ observedAt: minutesAgo(22) }).where(eq(schema.alertHistory.id, id));
    expect(await requeueMissedAlerts()).toBe(1);
  });

  it("opens nothing for an organization that is pending deletion", async () => {
    await alert(30);
    await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${orgId}`;
    expect(await requeueMissedAlerts()).toBe(0);
    await client`UPDATE organization SET deletion_requested_at = NULL WHERE id = ${orgId}`;
    expect(await requeueMissedAlerts()).toBe(1);
  });

  it("judges each alert by the incidents of its own source in its own project", async () => {
    const addMonitor = async (project: string, organization: string) => (await mockDatabase
      .insert(schema.monitors)
      .values({ organizationId: organization, projectId: project, name: randomUUID(), type: "http_request", target: "https://example.com", status: "down" })
      .returning())[0].id;
    const [otherOrg] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
    const [otherProject] = await mockDatabase.insert(schema.projects).values({ organizationId: otherOrg.id, name: "P" }).returning();
    const second = await addMonitor(projectId, orgId);
    const foreign = await addMonitor(otherProject.id, otherOrg.id);
    const alertOf = async (project: string, monitor: string, minutes: number) => (await mockDatabase
      .insert(schema.alertHistory)
      .values({ projectId: project, message: "down", type: "monitor_failure", target: "API", targetType: "monitor", monitorId: monitor, provider: "slack", status: "sent", sentAt: minutesAgo(minutes) })
      .returning())[0].id;
    // Two incidents of the first monitor; the newest reaches 20 minutes back.
    for (const minutes of [60, 20]) {
      await processSreBackgroundAlertTriageJob({ alertHistoryId: await alertOf(projectId, monitorId, minutes) });
      await client`UPDATE sre_incidents SET status = 'resolved', resolved_at = last_alert_at, open_source_key = NULL WHERE organization_id = ${orgId}`;
    }
    await alertOf(projectId, monitorId, 40);
    const missed = [await alertOf(projectId, monitorId, 10), await alertOf(projectId, second, 40), await alertOf(otherProject.id, foreign, 40)];
    enqueueMock.mockClear();
    expect(await requeueMissedAlerts()).toBe(3);
    expect(enqueueMock.mock.calls.map(([job]) => job.alertHistoryId).sort()).toEqual(missed.sort());
  });

  it("caps the batch per project", async () => {
    for (let i = 0; i < 12; i++) await alert(30 + i);
    expect(await requeueMissedAlerts()).toBe(10);
  });

  it("stops at the first enqueue failure (Redis still down)", async () => {
    await alert(30);
    await alert(31);
    enqueueMock.mockRejectedValueOnce(new Error("redis down"));
    expect(await requeueMissedAlerts()).toBe(0);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });
});

describe("one open incident per source", () => {
  it("joins the open incident when the unique index rejects a second one the lookup could not see", async () => {
    // Open automatic incident for the source with no linked alert: findOpenIncidentForSource cannot find it.
    const [existing] = await mockDatabase
      .insert(schema.sreIncidents)
      .values({ organizationId: orgId, projectId, incidentNumber: 1, title: "API down", status: "investigating", alertCount: 1, lastAlertAt: minutesAgo(30), openSourceKey: `monitor:${monitorId}` })
      .returning();

    const result = await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(20) });
    expect(result).toMatchObject({ success: true });

    const rows = await incidents();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(existing.id);
    expect(rows[0].alertCount).toBe(2);
    const links = await mockDatabase.select().from(schema.sreIncidentAlerts).where(eq(schema.sreIncidentAlerts.incidentId, existing.id));
    expect(links).toHaveLength(1);
    expect(links[0].role).toBe("related");
  });

  it("stamps the source key on a new incident and does not block opening after it resolves", async () => {
    await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(20) });
    const [first] = await incidents();
    expect(first.openSourceKey).toBe(`monitor:${monitorId}`);
    await mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: minutesAgo(15) }).where(eq(schema.sreIncidents.id, first.id));

    await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(1) });
    const rows = await incidents();
    expect(rows.filter((r) => r.status !== "resolved")).toHaveLength(1);
  });

  it("joins the open incident instead of failing when an automatic reopen would make a second one open", async () => {
    const [event] = await mockDatabase
      .insert(schema.sreAlertEvents)
      .values({ organizationId: orgId, projectId, fingerprintHash: "f".repeat(64), severity: "sev3", status: "firing", sourceType: "monitor", sourceId: monitorId, title: "API down", firedAt: minutesAgo(90) })
      .returning();
    const make = async (n: number, status: "triggered" | "resolved", createdMinutesAgo: number) => {
      const [row] = await mockDatabase
        .insert(schema.sreIncidents)
        .values({ organizationId: orgId, projectId, incidentNumber: n, title: "API down", status, alertCount: 1, lastAlertAt: minutesAgo(createdMinutesAgo), resolvedAt: status === "resolved" ? minutesAgo(10) : null, openSourceKey: `monitor:${monitorId}`, createdAt: minutesAgo(createdMinutesAgo) })
        .returning();
      await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: row.id, alertEventId: event.id, role: "trigger", alertFiredAt: minutesAgo(createdMinutesAgo) });
      return row;
    };
    const open = await make(1, "triggered", 120); // reopened by a person
    const recent = await make(2, "resolved", 60); // newest, auto-resolved 10 minutes ago
    await mockDatabase.insert(schema.sreIncidentTimelineEvents).values({ incidentId: recent.id, eventType: "state_change", eventData: { state: "resolved", automatic: "true" }, actorType: "system" });

    await processSreBackgroundAlertTriageJob({ alertHistoryId: await alert(1) });
    const rows = await incidents();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === recent.id)?.status).toBe("resolved");
    expect(rows.find((r) => r.id === open.id)?.alertCount).toBe(2);
  });
});

