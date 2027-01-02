/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/sre-daily-token-limit", () => ({ sreDailyTokenLimitResponse: jest.fn(async () => null) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock("@/sre/lib/triage-runner", () => ({ startSreIncidentTriage: jest.fn(), completeSreIncidentTriage: jest.fn() }));
jest.mock("@/lib/ai/ai-provider", () => ({ validateAIConfiguration: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: jest.fn(), isAuthError: () => false }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));

import { processSreBackgroundAlertTriageJob } from "./background-alert-triage";
import { getTriageSkippedReason, recordAutoInvestigationRefused, recordTriageSkipped } from "@/sre/lib/triage-skipped";
import { reconcileRecoveries } from "./incident-sweep";
import { GET as getAlertHistory } from "@/app/api/alerts/history/route";
import { requireAuthContext } from "@/lib/auth-context";
import { resolveIncident, resolveIncidentsOfDeletedSource } from "@/lib/sre/incident-lifecycle";
import { WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";
import { linkedAlertFields } from "@/lib/sre/incident-alert-snapshot";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { completeSreIncidentTriage, startSreIncidentTriage } from "@/sre/lib/triage-runner";

const execFileAsync = promisify(execFile);
const name = `alert_incidents_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let orgId: string;
let projectId: string;
let userId: string;
let monitorId: string;
let jobId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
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
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  jest.clearAllMocks();
  delete process.env.SRE_AUTOMATION_ENABLED;
  delete process.env.SRE_ENABLED;
  await client`TRUNCATE organization, "user" CASCADE`;
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  orgId = organization.id;
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: orgId, name: "P" }).returning();
  projectId = project.id;
  const [person] = await mockDatabase.insert(schema.user).values({ name: "Owner", email: `${randomUUID()}@example.com` }).returning();
  userId = person.id;
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: orgId, projectId, name: "Checkout API", type: "http_request", target: "https://example.com", status: "down" })
    .returning();
  monitorId = monitor.id;
  const [job] = await mockDatabase
    .insert(schema.jobs)
    .values({ organizationId: orgId, projectId, name: "Nightly export", cronSchedule: null, status: "failed" } as never)
    .returning();
  jobId = job.id;
});

// Alert times are anchored 20 minutes in the past so that person-made changes (stamped with
// the real clock) fall between them, as they would in production.
const base = Date.now() - 20 * 60_000;
const minutes = (n: number) => new Date(base + n * 60_000);

async function alert(
  type: string,
  at: Date,
  opts: { status?: "sent" | "failed" | "pending"; job?: boolean; provider?: string; dedupKey?: string; message?: string; observedAt?: Date } = {},
) {
  const [row] = await mockDatabase
    .insert(schema.alertHistory)
    .values({
      projectId,
      message: opts.message ?? `${type} message`,
      type: type as never,
      target: opts.job ? "Nightly export" : "Checkout API",
      targetType: opts.job ? "job" : "monitor",
      monitorId: opts.job ? null : monitorId,
      jobId: opts.job ? jobId : null,
      provider: opts.provider ?? "slack",
      status: opts.status ?? "sent",
      deliveryMetadata: opts.dedupKey ? ({ version: 1, correlation: { dedupKey: opts.dedupKey } } as never) : null,
      sentAt: at,
      observedAt: opts.observedAt ?? null,
    })
    .returning();
  return processSreBackgroundAlertTriageJob({ alertHistoryId: row.id });
}

async function incidents() {
  return mockDatabase
    .select({
      id: schema.sreIncidents.id,
      number: schema.sreIncidents.incidentNumber,
      alertCount: schema.sreIncidents.alertCount,
      status: schema.sreIncidents.status,
      severity: schema.sreIncidents.severity,
      resolvedAt: schema.sreIncidents.resolvedAt,
      resolutionSummary: schema.sreIncidents.resolutionSummary,
      acknowledgedAt: schema.sreIncidents.acknowledgedAt,
    })
    .from(schema.sreIncidents)
    .where(eq(schema.sreIncidents.organizationId, orgId))
    .orderBy(asc(schema.sreIncidents.incidentNumber));
}

async function states(incidentId: string) {
  const rows = await mockDatabase
    .select({ data: schema.sreIncidentTimelineEvents.eventData })
    .from(schema.sreIncidentTimelineEvents)
    .where(and(eq(schema.sreIncidentTimelineEvents.incidentId, incidentId), eq(schema.sreIncidentTimelineEvents.eventType, "state_change")))
    .orderBy(asc(schema.sreIncidentTimelineEvents.createdAt));
  return rows.map((row) => (row.data as { state?: string }).state);
}

it("opens one incident per failing monitor without AI, and dedups repeats", async () => {
  expect(await alert("monitor_failure", minutes(0))).toMatchObject({ success: true, skipped: true, reason: "ai_disabled" });
  await alert("monitor_failure", minutes(5));
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("triggered");
});

it("opens an incident even when the alert delivery failed, but not for pending rows", async () => {
  await alert("monitor_failure", minutes(0), { status: "pending" });
  expect(await incidents()).toHaveLength(0);
  await alert("monitor_failure", minutes(1), { status: "failed" });
  expect(await incidents()).toHaveLength(1);
});

it("auto-resolves an unacknowledged incident on recovery and reopens it on a quick relapse", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_recovery", minutes(10));
  let [row] = await incidents();
  expect(row.status).toBe("resolved");
  expect(row.resolutionSummary).toMatch(/Recovered automatically/);
  expect(jest.mocked(notifyIncidentEvent)).toHaveBeenCalledWith(expect.objectContaining({ event: "resolved", automatic: true }));

  await alert("monitor_failure", minutes(20));
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  [row] = rows;
  expect(row.status).toBe("triggered");
  expect(row.resolvedAt).toBeNull();
  expect(await states(row.id)).toContain("reopened");
});

it("opens a new incident when the relapse comes after the reopen window", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_recovery", minutes(10));
  await alert("monitor_failure", minutes(10 + 31));
  const rows = await incidents();
  expect(rows.map((r) => r.status)).toEqual(["resolved", "triggered"]);
});

it("leaves an acknowledged incident open on recovery with a single recovered note", async () => {
  await alert("monitor_failure", minutes(0));
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: minutes(1), acknowledgedByUserId: userId, assigneeUserId: userId }).where(eq(schema.sreIncidents.id, open.id));
  await alert("monitor_recovery", minutes(10));
  await alert("monitor_recovery", minutes(11));
  const [row] = await incidents();
  expect(row.status).toBe("triggered");
  expect((await states(row.id)).filter((s) => s === "recovered")).toHaveLength(1);
});

it("notes a failure that returns on an acknowledged incident, then notes the next recovery again", async () => {
  await alert("monitor_failure", minutes(0));
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: minutes(1), acknowledgedByUserId: userId }).where(eq(schema.sreIncidents.id, open.id));
  await alert("monitor_recovery", minutes(10));
  // A person acting after the recovery must not hide the returning failure.
  await mockDatabase.insert(schema.sreIncidentTimelineEvents).values({ incidentId: open.id, eventType: "state_change", eventData: { state: "assigned" }, actorType: "user", createdAt: new Date() });
  await alert("monitor_failure", minutes(12));
  await alert("monitor_recovery", minutes(14));
  expect((await states(open.id)).slice(1)).toEqual(["recovered", "assigned", "failure_returned", "recovered"]);
});

it("starts a new outage on an acknowledged incident whose check had passed for over half an hour, and tells people", async () => {
  await alert("monitor_failure", minutes(-60));
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: minutes(-59), acknowledgedByUserId: userId, assigneeUserId: userId, severity: "sev4", renotifyStoppedAt: minutes(-58) }).where(eq(schema.sreIncidents.id, open.id));
  await alert("monitor_recovery", minutes(-50));
  jest.mocked(notifyIncidentEvent).mockClear();
  await alert("monitor_failure", minutes(0));
  // The same failure, reported for a second channel.
  await alert("monitor_failure", minutes(0), { provider: "email" });
  const [row, ...others] = await incidents();
  expect(others).toEqual([]);
  expect(row).toMatchObject({ id: open.id, status: "triggered", acknowledgedAt: null, alertCount: 1 });
  expect(row.severity).not.toBe("sev4");
  expect(await states(row.id)).toEqual(expect.arrayContaining(["recovered", "failure_returned", "incident_updated"]));
  expect((await states(row.id)).filter((state) => state === "failure_returned")).toHaveLength(1);
  expect(jest.mocked(notifyIncidentEvent).mock.calls.filter(([input]) => input.event === "reopened")).toEqual([[expect.objectContaining({ incidentId: open.id, assigneeUserId: null, automatic: true })]]);
});

it.each([["monitor", false], ["job", true]])("tells people about a new outage of a %s when the recovery before it is read last", async (_name, job) => {
  const [failure, recovery] = job ? ["job_failed", "job_success"] : ["monitor_failure", "monitor_recovery"];
  await alert(failure, minutes(-60), { job });
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ createdAt: minutes(-60), acknowledgedAt: minutes(-59), acknowledgedByUserId: userId, assigneeUserId: userId, severity: "sev4", renotifyStoppedAt: minutes(-58) }).where(eq(schema.sreIncidents.id, open.id));
  if (job) await mockDatabase.insert(schema.runs).values({ jobId, projectId, status: "failed", completedAt: minutes(0) } as never);
  await alert(failure, minutes(0), { job });
  expect((await incidents())[0].acknowledgedAt).not.toBeNull();
  jest.mocked(notifyIncidentEvent).mockClear();
  await alert(recovery, minutes(-50), { job });
  const [row, ...others] = await incidents();
  expect([row, others]).toMatchObject([{ id: open.id, status: "triggered", acknowledgedAt: null, alertCount: 1 }, []]);
  expect(row.severity).not.toBe("sev4");
  expect(jest.mocked(notifyIncidentEvent).mock.calls.map(([input]) => [input.event, input.assigneeUserId])).toEqual([["reopened", null]]);
});

it("changes nothing when a job had failed again ten minutes after a recovery that is read last", async () => {
  await alert("job_failed", minutes(-60), { job: true });
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ createdAt: minutes(-60), acknowledgedAt: minutes(-59), acknowledgedByUserId: userId }).where(eq(schema.sreIncidents.id, open.id));
  await mockDatabase.insert(schema.runs).values([-40, 0].map((at) => ({ jobId, projectId, status: "failed", completedAt: minutes(at) })) as never);
  await alert("job_failed", minutes(0), { job: true });
  await alert("job_success", minutes(-50), { job: true });
  expect((await incidents())[0].acknowledgedAt).not.toBeNull();
  expect(await states(open.id)).not.toContain("failure_returned");
});

it("looks past a run that a worker restart cut off when it dates a job's new outage", async () => {
  await alert("job_failed", minutes(-60), { job: true });
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ createdAt: minutes(-60), acknowledgedAt: minutes(-59), acknowledgedByUserId: userId }).where(eq(schema.sreIncidents.id, open.id));
  await mockDatabase.insert(schema.runs).values([
    { jobId, projectId, status: "failed", errorDetails: WORKER_INTERRUPTED_ERROR, completedAt: minutes(-40) },
    { jobId, projectId, status: "failed", completedAt: minutes(0) },
  ] as never);
  await alert("job_failed", minutes(0), { job: true });
  await alert("job_success", minutes(-50), { job: true });
  expect((await incidents())[0].acknowledgedAt).toBeNull();
  expect(await states(open.id)).toContain("failure_returned");
});

it.each([["ten minutes", -40, true], ["forty minutes", -10, false]])("a repeat of a job's failure is judged by when the job began to fail again: after %s", async (_name, began, taken) => {
  await alert("job_failed", minutes(-60), { job: true });
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: minutes(-59), acknowledgedByUserId: userId }).where(eq(schema.sreIncidents.id, open.id));
  await alert("job_success", minutes(-50), { job: true });
  expect(await states(open.id)).toContain("recovered");
  await mockDatabase.insert(schema.runs).values([began, 0].map((at) => ({ jobId, projectId, status: "failed", completedAt: minutes(at) })) as never);
  await alert("job_failed", minutes(0), { job: true });
  expect((await incidents())[0].acknowledgedAt !== null).toBe(taken);
});

it("does not reopen on a failure that fired before the automatic recovery", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_recovery", minutes(10));
  await alert("job_failed", minutes(9), { job: false });
  const rows = await incidents();
  // Joined to the incident it belongs to: no reopen and no duplicate incident.
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("resolved");
  expect(await states(rows[0].id)).not.toContain("reopened");
});

it("does not note a failure as returned when it fired before the recovery", async () => {
  await alert("monitor_failure", minutes(0));
  const [open] = await incidents();
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: minutes(1), acknowledgedByUserId: userId }).where(eq(schema.sreIncidents.id, open.id));
  await alert("monitor_recovery", minutes(10));
  await alert("job_failed", minutes(8), { job: false });
  expect(await states(open.id)).not.toContain("failure_returned");
});

it("keeps each incident's alert as it was when linked, after later failures reuse the alert row", async () => {
  await alert("monitor_failure", minutes(0), { message: "first: 502 from checkout" });
  await alert("monitor_recovery", minutes(5));
  await alert("monitor_failure", minutes(5 + 31), { message: "second: DNS timeout" });
  const [first, second] = await incidents();
  const linked = async (incidentId: string) =>
    mockDatabase
      .select({ description: linkedAlertFields.description, firedAt: linkedAlertFields.firedAt })
      .from(schema.sreIncidentAlerts)
      .innerJoin(schema.sreAlertEvents, eq(schema.sreAlertEvents.id, schema.sreIncidentAlerts.alertEventId))
      .where(eq(schema.sreIncidentAlerts.incidentId, incidentId));
  expect(await linked(first.id)).toEqual([{ description: "first: 502 from checkout", firedAt: minutes(0) }]);
  expect(await linked(second.id)).toEqual([{ description: "second: DNS timeout", firedAt: minutes(36) }]);
});

it("does not reopen an incident a person resolved, even within the window", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_recovery", minutes(5));
  await alert("monitor_failure", minutes(8)); // reopened
  const [reopened] = await incidents();
  const resolved = await resolveIncident({ organizationId: orgId, projectId, userId }, reopened.id, "Fixed the deploy");
  expect(resolved.ok).toBe(true);
  await alert("monitor_failure", minutes(25)); // after the person's resolve, inside the 30 min window
  const rows = await incidents();
  expect(rows.map((r) => r.status)).toEqual(["resolved", "triggered"]);
});

it("ignores a recovery that is older than the latest failure", async () => {
  await alert("monitor_failure", minutes(0));
  // Failure at 12 is processed before the (older) recovery at 10.
  await alert("monitor_failure", minutes(12));
  await alert("monitor_recovery", minutes(10));
  const [row] = await incidents();
  expect(row.status).toBe("triggered");
});

const sourceRecovery = (at: Date, job = false) =>
  processSreBackgroundAlertTriageJob({
    sourceRecovery: { sourceType: job ? "job" : "monitor", sourceId: job ? jobId : monitorId, recoveredAt: at.toISOString() },
  });

it.each([true, false])("counts channel-free job failures once and respects autoResolveIncident=%s", async (autoResolveIncident) => {
  await mockDatabase.update(schema.jobs).set({
    alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true, alertOnTimeout: true, autoResolveIncident },
  } as never).where(eq(schema.jobs.id, jobId));
  const signal = (type: string, at: number) => processSreBackgroundAlertTriageJob({
    sourceFailure: { sourceType: "job", sourceId: jobId, type, message: "failed", firedAt: minutes(at).toISOString() },
  });
  await signal("job_failed", 0);
  await signal("job_failed", 0);
  await signal("job_timeout", 12);
  expect(await incidents()).toMatchObject([{ status: "triggered", alertCount: 2 }]);
  await sourceRecovery(minutes(15), true);
  expect(await incidents()).toMatchObject([{ status: autoResolveIncident ? "resolved" : "triggered" }]);
});

it("announces a channel-free job's reopen as raised by an alert", async () => {
  await mockDatabase.update(schema.jobs).set({ alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true } } as never).where(eq(schema.jobs.id, jobId));
  const fail = (at: number) => processSreBackgroundAlertTriageJob({
    sourceFailure: { sourceType: "job", sourceId: jobId, type: "job_failed", message: "failed", firedAt: minutes(at).toISOString() },
  });
  await fail(0);
  await sourceRecovery(minutes(5), true);
  await fail(8);
  expect(await incidents()).toMatchObject([{ status: "triggered" }]);
  expect(notifyIncidentEvent).toHaveBeenLastCalledWith(expect.objectContaining({ event: "reopened", automatic: true, triggerAlertType: "job_failed" }));
});

it("auto-resolves on a worker recovery signal with no recovery alert recorded", async () => {
  await alert("monitor_failure", minutes(0));
  expect(await sourceRecovery(minutes(5))).toEqual({ success: true, skipped: true, reason: "recovery_handled" });
  const [row] = await incidents();
  expect(row.status).toBe("resolved");
  // A recovery alert for the same recovery afterwards changes nothing.
  await alert("monitor_recovery", minutes(5));
  expect(await incidents()).toHaveLength(1);
});

it("ignores a worker recovery signal older than the latest failure", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_failure", minutes(12));
  await sourceRecovery(minutes(10));
  const [row] = await incidents();
  expect(row.status).toBe("triggered");
});

// sent_at is the claim time on a pending row; observed_at is when the check or run happened.
describe("recovery and failure compare on the check's own time", () => {
  it("a pending failure observed before the recovery does not block it, though claimed after it", async () => {
    await alert("monitor_failure", minutes(0));
    await alert("monitor_failure", minutes(20), { status: "pending", observedAt: minutes(5) });
    await sourceRecovery(minutes(10));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("a pending failure observed after the recovery still blocks it", async () => {
    await alert("monitor_failure", minutes(0));
    await alert("monitor_failure", minutes(13), { status: "pending", observedAt: minutes(12) });
    await sourceRecovery(minutes(10));
    expect((await incidents())[0].status).toBe("triggered");
  });

  it("a delivered row from an older worker (no observed_at) keeps comparing on sent_at", async () => {
    await alert("monitor_failure", minutes(0));
    await alert("monitor_failure", minutes(12));
    await sourceRecovery(minutes(10));
    expect((await incidents())[0].status).toBe("triggered");
  });

  // Older workers' pending rows have no observed_at: sent_at is the claim time. base is 20 minutes ago.
  it("an older worker's abandoned pending claim (older than the stale-claim age) does not block", async () => {
    await alert("monitor_failure", minutes(0));
    await alert("monitor_failure", minutes(15), { status: "pending" }); // 5 minutes ago: abandoned
    await sourceRecovery(minutes(10));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("an older worker's live pending claim made after the recovery blocks it", async () => {
    await alert("monitor_failure", minutes(0));
    await alert("monitor_failure", minutes(19.5), { status: "pending" }); // 30 seconds ago: still being sent
    await sourceRecovery(minutes(19));
    expect((await incidents())[0].status).toBe("triggered");
  });

  it("an older worker's live pending claim made before the recovery does not block it", async () => {
    await alert("monitor_failure", minutes(0));
    await alert("monitor_failure", minutes(19.5), { status: "pending" });
    await sourceRecovery(minutes(19.8));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("a job recovery row is dated by its run, not by when it was sent", async () => {
    await alert("job_failed", minutes(0), { job: true });
    await alert("job_failed", minutes(13), { job: true, observedAt: minutes(12) });
    // The passing run finished at 10, before the failed run at 12; its alert went out at 15.
    await alert("job_success", minutes(15), { job: true, observedAt: minutes(10) });
    expect((await incidents())[0].status).toBe("triggered");
  });

  it("a job failure observed before the recovery resolves, though its alert was sent after it", async () => {
    await alert("job_failed", minutes(0), { job: true });
    await alert("job_failed", minutes(20), { job: true, observedAt: minutes(5) });
    await sourceRecovery(minutes(10), true);
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("an auto-resolve dated in the past still moves updatedAt forward", async () => {
    await alert("monitor_failure", minutes(0));
    const before = Date.now();
    await sourceRecovery(minutes(5));
    const [row] = await mockDatabase
      .select({ resolvedAt: schema.sreIncidents.resolvedAt, updatedAt: schema.sreIncidents.updatedAt })
      .from(schema.sreIncidents)
      .where(eq(schema.sreIncidents.organizationId, orgId));
    expect(row.resolvedAt!.getTime()).toBe(minutes(5).getTime());
    expect(row.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe("an incident that groups a check and a job", () => {
  const link = async () => {
    await alert("monitor_failure", minutes(0));
    const [incident] = await incidents();
    const [event] = await mockDatabase
      .insert(schema.sreAlertEvents)
      .values({ organizationId: orgId, projectId, fingerprintHash: "f".repeat(64), dedupKey: [projectId, "job", jobId, "job_failed"].join(":"), severity: "sev2", status: "firing", sourceType: "job", sourceId: jobId, title: "Nightly export: Job failed", firedAt: minutes(1) } as never)
      .returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: event.id, role: "related" });
  };
  const monitorRecovers = () => processSreBackgroundAlertTriageJob({ sourceRecovery: { sourceType: "monitor", sourceId: monitorId, recoveredAt: minutes(5).toISOString() } });

  it("waits for a job that is running again after its failure", async () => {
    await link();
    await mockDatabase.update(schema.jobs).set({ status: "running" }).where(eq(schema.jobs.id, jobId));
    await monitorRecovers();
    expect((await incidents())[0].status).toBe("triggered");
  });

  it("notes a job once when both its failure and its timeout end", async () => {
    await link();
    const [row] = await incidents();
    const [second] = await mockDatabase
      .insert(schema.monitors)
      .values({ organizationId: orgId, projectId, name: "Checkout API EU", type: "http_request", target: "https://example.com/web", status: "down" })
      .returning();
    const events = await mockDatabase
      .insert(schema.sreAlertEvents)
      .values([
        { organizationId: orgId, projectId, fingerprintHash: "d".repeat(64), dedupKey: [projectId, "job", jobId, "job_timeout"].join(":"), severity: "sev2", status: "firing", sourceType: "job", sourceId: jobId, title: "Nightly export: Job timed out", firedAt: minutes(2) },
        // Keeps the incident open.
        { organizationId: orgId, projectId, fingerprintHash: "e".repeat(64), dedupKey: [projectId, "monitor", second.id, "monitor_failure"].join(":"), severity: "sev2", status: "firing", sourceType: "monitor", sourceId: second.id, title: "Checkout API EU: Monitor down", firedAt: minutes(1) },
      ] as never)
      .returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values(events.map(({ id }) => ({ incidentId: row.id, alertEventId: id, role: "related" as const })));
    await mockDatabase.insert(schema.runs).values({ jobId, projectId, status: "passed", completedAt: minutes(4) } as never);
    await monitorRecovers();
    // One for the check that signalled and one for the job.
    expect((await states(row.id)).filter((state) => state === "source_recovered")).toHaveLength(2);
  });

  it("does not wait for a job that is being deleted", async () => {
    await link();
    await mockDatabase.update(schema.jobs).set({ deletingAt: new Date() }).where(eq(schema.jobs.id, jobId));
    await monitorRecovers();
    expect((await incidents())[0].status).toBe("resolved");
  });
});

describe("an incident that groups two failing checks", () => {
  let secondId: string;
  const setMonitor = (id: string, set: Record<string, unknown>) =>
    mockDatabase.update(schema.monitors).set(set as never).where(eq(schema.monitors.id, id));
  const failure = (id: string, at: Date) =>
    processSreBackgroundAlertTriageJob({
      sourceFailure: { sourceType: "monitor", sourceId: id, type: "monitor_failure", message: "HTTP 503 Service Unavailable", firedAt: at.toISOString() },
    });
  const recovery = async (id: string, at: Date) => {
    await setMonitor(id, { status: "up", lastStatusChangeAt: at });
    await processSreBackgroundAlertTriageJob({ sourceRecovery: { sourceType: "monitor", sourceId: id, recoveredAt: at.toISOString() } });
  };

  beforeEach(async () => {
    const [second] = await mockDatabase
      .insert(schema.monitors)
      .values({ organizationId: orgId, projectId, name: "Checkout API EU", type: "http_request", target: "https://example.com/web", status: "down" })
      .returning();
    secondId = second.id;
    const [service] = await mockDatabase.insert(schema.sreServices).values({ organizationId: orgId, projectId, name: "Checkout" } as never).returning();
    await mockDatabase.insert(schema.sreServiceResources).values([monitorId, secondId].map((id) => ({ serviceId: service.id, resourceType: "monitor", resourceId: id })) as never);
    await setMonitor(monitorId, { alertConfig: { enabled: false, incidentEnabled: true } });
    await setMonitor(secondId, { alertConfig: { enabled: false, incidentEnabled: true } });
    await failure(monitorId, minutes(0));
    await failure(secondId, minutes(1));
    expect(await incidents()).toHaveLength(1);
  });

  it("stays open while the second check still fails, and ends when that one recovers", async () => {
    await recovery(monitorId, minutes(5));
    let [row] = await incidents();
    expect(row.status).toBe("triggered");
    expect(await states(row.id)).toContain("source_recovered");
    expect(jest.mocked(notifyIncidentEvent)).not.toHaveBeenCalledWith(expect.objectContaining({ event: "resolved" }));

    await recovery(secondId, minutes(8));
    [row] = await incidents();
    expect(row.status).toBe("resolved");
    expect(row.resolutionSummary).toMatch(/Checkout API EU passed again/);
  });

  it("stays open when the joined check recovers first, and ends with the one that opened it", async () => {
    await recovery(secondId, minutes(5));
    expect((await incidents())[0].status).toBe("triggered");
    await recovery(monitorId, minutes(8));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("stays open when a check that had recovered is down again and its new alert is still queued", async () => {
    await recovery(monitorId, minutes(5));
    await setMonitor(monitorId, { status: "down", lastStatusChangeAt: minutes(7) });
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe("triggered");
    // Neither does the sweep close it, and the queued alert joins the incident instead of being dropped.
    expect(await reconcileRecoveries()).toBe(0);
    await failure(monitorId, minutes(7));
    expect((await incidents())[0].status).toBe("triggered");
    await recovery(monitorId, minutes(9));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("closes once a check that was briefly down again without an alert is back up, even if its signal is lost", async () => {
    await recovery(monitorId, minutes(5));
    await setMonitor(monitorId, { status: "down", lastStatusChangeAt: minutes(7) });
    await recovery(secondId, minutes(8));
    await setMonitor(monitorId, { status: "up", lastStatusChangeAt: minutes(9) });
    expect(await reconcileRecoveries()).toBe(1);
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("stays open while a check that failed again has passed fewer times than its recovery threshold", async () => {
    const passed = (at: Date, count: number) =>
      mockDatabase.insert(schema.monitorResults).values({ monitorId, checkedAt: at, status: "up", isUp: true, consecutiveSuccessCount: count } as never);
    await setMonitor(monitorId, { alertConfig: { enabled: false, incidentEnabled: true, recoveryThreshold: 3 } });
    await recovery(monitorId, minutes(5));
    // Down again at 6 without an alert, then one pass at 7.
    await setMonitor(monitorId, { lastStatusChangeAt: minutes(7) });
    await passed(minutes(7), 1);
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe("triggered");
    expect(await reconcileRecoveries()).toBe(0);
    await passed(minutes(9), 3);
    expect(await reconcileRecoveries()).toBe(1);
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("stays open while a job that failed again has passed fewer times than its recovery threshold", async () => {
    const run = (status: string, at: number) => mockDatabase.insert(schema.runs).values({ jobId, projectId, status, completedAt: minutes(at) } as never);
    const [incident] = await incidents();
    await mockDatabase.update(schema.jobs).set({ alertConfig: { enabled: false, incidentEnabled: true, recoveryThreshold: 2 } } as never);
    await mockDatabase.insert(schema.sreAlertEvents).values({
      organizationId: orgId, projectId, sourceType: "job", sourceId: jobId, title: "Nightly export: Job failed", dedupKey: `job:${jobId}:job_failed`, fingerprintHash: "nightly", status: "resolved", firedAt: minutes(2), resolvedAt: minutes(4),
    } as never);
    const [jobAlert] = await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.sourceId, jobId));
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: jobAlert.id, role: "related", createdAt: minutes(2) } as never);
    await run("failed", 5);
    await run("passed", 6);
    await recovery(monitorId, minutes(7));
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe("triggered");
    await run("passed", 9);
    expect(await reconcileRecoveries()).toBe(1);
  });

  it.each([
    ["failed", null, "triggered"],
    ["error", null, "triggered"],
    ["error", "Cancellation requested by user", "resolved"],
    // A worker restart cut the run off: it sends no alert and says nothing about the job.
    ["failed", WORKER_INTERRUPTED_ERROR, "resolved"],
    ["error", WORKER_INTERRUPTED_ERROR, "resolved"],
  ])("a grouped job whose latest run is %s (%s) after its recovery leaves the incident %s", async (status, errorDetails, expected) => {
    const [incident] = await incidents();
    await alert("job_failed", minutes(2), { job: true });
    // Grouped by hand: how the job joined does not matter here.
    const [jobAlert] = await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.sourceId, jobId));
    await mockDatabase.delete(schema.sreIncidents).where(ne(schema.sreIncidents.id, incident.id));
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: jobAlert.id, role: "related", createdAt: minutes(2) } as never);
    await recovery(monitorId, minutes(4));
    await mockDatabase.insert(schema.runs).values({ jobId, projectId, status: "passed", completedAt: minutes(5) } as never);
    await alert("job_success", minutes(5), { job: true });
    await mockDatabase.insert(schema.runs).values({ jobId, projectId, status, errorDetails, completedAt: minutes(6) } as never);
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe(expected);
  });

  it("does not wait for a check that was paused while down", async () => {
    await setMonitor(secondId, { enabled: false });
    await recovery(monitorId, minutes(5));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it.each([
    ["paused", { status: "paused" }],
    ["disabled", { enabled: false }],
    ["being deleted", { deletingAt: new Date() }],
  ])("does not wait for the opening check once it is %s while down", async (_name, set) => {
    await setMonitor(monitorId, set);
    await recovery(secondId, minutes(5));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("keeps the opening check's auto-resolve switch when the joined check recovers last", async () => {
    await setMonitor(monitorId, { alertConfig: { enabled: false, incidentEnabled: true, autoResolveIncident: false } });
    await recovery(monitorId, minutes(5));
    await recovery(secondId, minutes(8));
    const [row] = await incidents();
    expect(row.status).toBe("triggered");
    expect(await states(row.id)).toContain("recovered");
  });

  it.each([
    ["the opening check", false, "triggered"],
    ["the joined check", true, "resolved"],
  ])("follows the opening check in either recovery order when auto-resolve is off on %s", async (_name, openerAllows, expected) => {
    await setMonitor(openerAllows ? secondId : monitorId, { alertConfig: { enabled: false, incidentEnabled: true, autoResolveIncident: false } });
    await recovery(monitorId, minutes(5));
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe(expected);
  });

  it("notes each recovery once, however often it is reported, and again after a new outage", async () => {
    const notes = async () => (await states((await incidents())[0].id)).filter((state) => state === "source_recovered").length;
    await recovery(monitorId, minutes(5));
    await recovery(monitorId, minutes(5));
    await recovery(monitorId, minutes(6));
    expect(await notes()).toBe(1);
    await setMonitor(monitorId, { status: "down" });
    await failure(monitorId, minutes(7));
    await recovery(monitorId, minutes(8));
    expect(await notes()).toBe(2);
  });

  it("stays open while the second check has passed fewer times than its recovery threshold", async () => {
    // One pass sets the status to up; the alert keeps firing until the third.
    await setMonitor(secondId, { status: "up", lastStatusChangeAt: minutes(4), alertConfig: { enabled: false, incidentEnabled: true, recoveryThreshold: 3 } });
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: secondId, checkedAt: minutes(4), status: "up", isUp: true, consecutiveSuccessCount: 1 } as never);
    await recovery(monitorId, minutes(5));
    expect((await incidents())[0].status).toBe("triggered");
    await recovery(secondId, minutes(6));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("does not wait for a check whose recovery signal was lost, and closes at the later recovery", async () => {
    await setMonitor(secondId, { status: "up", lastStatusChangeAt: minutes(6) });
    await recovery(monitorId, minutes(5));
    const [row] = await incidents();
    expect(row.status).toBe("resolved");
    expect(row.resolvedAt).toEqual(minutes(6));
    const firing = await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.status, "firing"));
    expect(firing).toHaveLength(0);
  });

  it("notes a lost recovery found while another check still fails", async () => {
    const [third] = await mockDatabase
      .insert(schema.monitors)
      .values({ organizationId: orgId, projectId, name: "Checkout API US", type: "http_request", target: "https://example.com/us", status: "down", alertConfig: { enabled: false, incidentEnabled: true } } as never)
      .returning();
    const [service] = await mockDatabase.select().from(schema.sreServices);
    await mockDatabase.insert(schema.sreServiceResources).values({ serviceId: service.id, resourceType: "monitor", resourceId: third.id } as never);
    await failure(third.id, minutes(2));
    expect(await incidents()).toHaveLength(1);
    await setMonitor(secondId, { status: "up", lastStatusChangeAt: minutes(4) });
    await recovery(monitorId, minutes(5));
    // The late signal finds the alert already ended and must not repeat the note.
    await recovery(secondId, minutes(5));
    const rows = await mockDatabase.select({ data: schema.sreIncidentTimelineEvents.eventData }).from(schema.sreIncidentTimelineEvents);
    const notes = rows.map(({ data }) => data as { state?: string; comment?: string }).filter((data) => data.state === "source_recovered").map((data) => data.comment);
    expect(notes.sort()).toEqual([
      "Checkout API EU recovered; Checkout API US is still failing",
      "Checkout API recovered; Checkout API US is still failing",
    ]);
  });

  it.each([
    ["paused", { status: "paused" }],
    ["disabled", { enabled: false }],
    ["being deleted", { deletingAt: new Date() }],
  ])("is ended by the sweep when the last failing check is %s after the opening check recovered", async (_name, set) => {
    await setMonitor(monitorId, { status: "up", lastStatusChangeAt: minutes(0.5) });
    await processSreBackgroundAlertTriageJob({ sourceRecovery: { sourceType: "monitor", sourceId: monitorId, recoveredAt: minutes(0.5).toISOString() } });
    expect(await reconcileRecoveries()).toBe(0);
    expect((await incidents())[0].status).toBe("triggered");
    await setMonitor(secondId, set);
    expect(await reconcileRecoveries()).toBe(1);
    const [row] = await incidents();
    expect(row.status).toBe("resolved");
    // Not before the paused check's own failure, which would let that failure open a new incident.
    expect(row.resolvedAt).toEqual(minutes(1));
  });

  it("is ended by the sweep when the opening check is paused after the joined check recovered", async () => {
    await recovery(secondId, minutes(5));
    expect(await reconcileRecoveries()).toBe(0);
    await setMonitor(monitorId, { status: "paused" });
    expect(await reconcileRecoveries()).toBe(1);
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("ends an incident a person opened from an alert when the joined check recovers last", async () => {
    await mockDatabase.update(schema.sreIncidents).set({ createdByUserId: userId, createdAt: minutes(2) });
    await recovery(monitorId, minutes(5));
    expect((await incidents())[0].status).toBe("triggered");
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("ends an incident a person opened from an alert when the last failing check is deleted", async () => {
    await mockDatabase.update(schema.sreIncidents).set({ createdByUserId: userId });
    await recovery(monitorId, minutes(5));
    await setMonitor(secondId, { deletingAt: new Date() });
    await mockDatabase.transaction((tx) => resolveIncidentsOfDeletedSource(tx, { organizationId: orgId, projectId, sourceType: "monitor", sourceId: secondId, targetName: "Checkout API EU" }));
    expect(await incidents()).toMatchObject([{ status: "resolved", resolutionSummary: "Resolved automatically: Checkout API EU was deleted." }]);
  });

  it("never ends an incident a person declared", async () => {
    await mockDatabase.update(schema.sreIncidents).set({ createdByUserId: userId });
    await mockDatabase.update(schema.sreIncidentAlerts).set({ role: "related" });
    await recovery(monitorId, minutes(5));
    await recovery(secondId, minutes(8));
    expect((await incidents())[0].status).toBe("triggered");
    await mockDatabase.transaction((tx) => resolveIncidentsOfDeletedSource(tx, { organizationId: orgId, projectId, sourceType: "monitor", sourceId: secondId, targetName: "Checkout API EU" }));
    expect((await incidents())[0].status).toBe("triggered");
  });
});

it("a person's resolve ends an SSL alert, which no passing check ends, but not a check that still fails", async () => {
  const firing = async () =>
    (await mockDatabase.select({ title: schema.sreAlertEvents.title }).from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.status, "firing"))).length;
  await alert("ssl_expiring", minutes(1), { message: "SSL certificate expires in 6 days" });
  const [ssl] = await incidents();
  expect(await firing()).toBe(1);
  await resolveIncident({ organizationId: orgId, projectId, userId }, ssl.id, "Renewed the certificate");
  expect(await firing()).toBe(0);

  await alert("monitor_failure", minutes(2));
  const down = (await incidents()).find((row) => row.status !== "resolved")!;
  await resolveIncident({ organizationId: orgId, projectId, userId }, down.id, "Known outage");
  expect(await firing()).toBe(1);
});

it("resolving a reopened older incident leaves an alert that a newer open incident now owns", async () => {
  const actor = { organizationId: orgId, projectId, userId };
  const firing = async () => (await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.status, "firing"))).length;
  await alert("ssl_expiring", minutes(1), { message: "SSL certificate expires in 6 days" });
  const [older] = await incidents();
  await resolveIncident(actor, older.id, "Renewed the certificate");
  await mockDatabase.update(schema.sreIncidents).set({ resolvedAt: minutes(2) });
  await alert("ssl_expiring", minutes(10), { message: "SSL certificate expires in 5 days" });
  const newer = (await incidents()).find((row) => row.id !== older.id)!;
  expect(newer.status).toBe("triggered");
  // The Edit form can reopen the older incident.
  await mockDatabase.update(schema.sreIncidents).set({ status: "investigating", resolvedAt: null }).where(eq(schema.sreIncidents.id, older.id));
  await resolveIncident(actor, older.id, "Closed again");
  expect(await firing()).toBe(1);
  await resolveIncident(actor, newer.id, "Renewed the certificate");
  expect(await firing()).toBe(0);
});

it("resolving an incident leaves an SSL alert that another open incident still holds, also one created earlier", async () => {
  const actor = { organizationId: orgId, projectId, userId };
  const firing = async () => (await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.status, "firing"))).length;
  await alert("ssl_expiring", minutes(1), { message: "SSL certificate expires in 6 days" });
  const [ssl] = await incidents();
  const [event] = await mockDatabase.select().from(schema.sreAlertEvents);
  const [declared] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: orgId, projectId, incidentNumber: 900, title: "Declared", status: "triggered", severity: "sev3", createdByUserId: userId, createdAt: minutes(-60) } as never)
    .returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: declared.id, alertEventId: event.id, role: "related" } as never);
  await resolveIncident(actor, ssl.id, "Handled in the declared incident");
  expect(await firing()).toBe(1);
  await resolveIncident(actor, declared.id, "Renewed the certificate");
  expect(await firing()).toBe(0);
});

const sourceFailure = (at: Date) =>
  processSreBackgroundAlertTriageJob({
    sourceFailure: { sourceType: "monitor", sourceId: monitorId, type: "monitor_failure", message: "down", firedAt: at.toISOString() },
  });
const makeIncidentOnly = () =>
  mockDatabase
    .update(schema.monitors)
    .set({ alertConfig: { enabled: false, incidentEnabled: true } as never })
    .where(eq(schema.monitors.id, monitorId));

it("a newer incident-only failure blocks an older recovery", async () => {
  await makeIncidentOnly();
  await sourceFailure(minutes(0));
  await sourceFailure(minutes(12)); // no alert_history row for either
  await sourceRecovery(minutes(10));
  const [row] = await incidents();
  expect(row.status).toBe("triggered");
  // A recovery after the latest failure still resolves it.
  await sourceRecovery(minutes(14));
  expect((await incidents())[0].status).toBe("resolved");
});

it("another source's newer failure does not block this source's recovery", async () => {
  await makeIncidentOnly();
  await sourceFailure(minutes(0));
  await alert("job_failed", minutes(12), { job: true }); // a different source fires after the recovery time
  await sourceRecovery(minutes(10));
  const rows = await incidents();
  expect(rows[0].status).toBe("resolved");
});

it("records and resolves a failure processed after the monitor already recovered", async () => {
  // A retry or a queue backlog: the monitor was back up at 5 before the failure from 0 is processed.
  await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutes(5) }).where(eq(schema.monitors.id, monitorId));
  expect(await alert("monitor_failure", minutes(0))).toEqual({ success: true, skipped: true, reason: "recovered_before_triage" });
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("resolved");
});

it("keeps a failure open when the monitor went up only before it fired", async () => {
  await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutes(-5) }).where(eq(schema.monitors.id, monitorId));
  await alert("monitor_failure", minutes(0));
  const [row] = await incidents();
  expect(row.status).toBe("triggered");
});

it("resolves a job failure processed after a later passing run, and job recovery signals", async () => {
  await mockDatabase.insert(schema.runs).values({ jobId, projectId, status: "passed", completedAt: minutes(6) } as never);
  await alert("job_failed", minutes(0), { job: true });
  expect((await incidents())[0].status).toBe("resolved");

  await alert("job_failed", minutes(60), { job: true });
  await sourceRecovery(minutes(70), true);
  const rows = await incidents();
  expect(rows.at(-1)!.status).toBe("resolved");
});

it("alert history links each alert to the incident it belonged to", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_recovery", minutes(5));
  await alert("monitor_failure", minutes(70)); // after the reopen window: a new incident
  jest.mocked(requireAuthContext).mockResolvedValue({ organizationId: orgId, project: { id: projectId } } as never);
  const response = await getAlertHistory(new Request("http://localhost/api/alerts/history") as never);
  const rows = (await response.json()) as Array<{ type: string; timestamp: string; incident: { number: number } | null }>;
  const [first, second] = await incidents();
  const byTime = rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  expect(byTime.map((row) => [row.type, row.incident?.number ?? null])).toEqual([
    ["monitor_failure", first.number],
    ["monitor_recovery", first.number],
    ["monitor_failure", second.number],
  ]);
});

it("alert history links a recovery sent late to the incident it resolved", async () => {
  await alert("monitor_failure", minutes(0));
  // The check passed at 10; the recovery alert went out at 15. The incident resolved at 10.
  await alert("monitor_recovery", minutes(15), { observedAt: minutes(10) });
  expect((await incidents())[0].resolvedAt?.getTime()).toBe(minutes(10).getTime());
  jest.mocked(requireAuthContext).mockResolvedValue({ organizationId: orgId, project: { id: projectId } } as never);
  const rows = (await (await getAlertHistory(new Request("http://localhost/api/alerts/history") as never)).json()) as Array<{ type: string; incident: { number: number } | null }>;
  const [incident] = await incidents();
  expect(rows.find((row) => row.type === "monitor_recovery")?.incident?.number).toBe(incident.number);
});

it("alert history does not link alerts to unrelated or later incidents", async () => {
  // An SSL alert never belongs to an up/down incident, and an old alert with no incident stays unlinked.
  await mockDatabase.update(schema.monitors).set({ alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true, failureThreshold: 1, recoveryThreshold: 1, incidentEnabled: false } }).where(eq(schema.monitors.id, monitorId));
  await alert("monitor_failure", new Date(base - 3 * 60 * 60_000));
  await mockDatabase.update(schema.monitors).set({ alertConfig: null }).where(eq(schema.monitors.id, monitorId));
  await alert("monitor_failure", minutes(0));
  await mockDatabase.insert(schema.alertHistory).values({ projectId, message: "ssl", type: "ssl_expiring", target: "Checkout API", targetType: "monitor", monitorId, provider: "slack", status: "sent", sentAt: minutes(1) });
  jest.mocked(requireAuthContext).mockResolvedValue({ organizationId: orgId, project: { id: projectId } } as never);
  const rows = (await (await getAlertHistory(new Request("http://localhost/api/alerts/history") as never)).json()) as Array<{ type: string; timestamp: string; incident: { number: number } | null }>;
  const [only] = await incidents();
  expect(rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp)).map((row) => [row.type, row.incident?.number ?? null])).toEqual([
    ["monitor_failure", null],
    ["monitor_failure", only.number],
    ["ssl_expiring", null],
  ]);
});

describe("a late failure with a recovery threshold above 1 (INC-4)", () => {
  const threshold = (recoveryThreshold: number) => ({ enabled: true, notificationProviders: [], alertOnFailure: true, failureThreshold: 1, recoveryThreshold });
  const passes = (count: number) =>
    mockDatabase.insert(schema.monitorResults).values({ monitorId, checkedAt: minutes(6), status: "up", isUp: true, consecutiveSuccessCount: count });

  it("stays open until the monitor passed the threshold in a row", async () => {
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutes(5), alertConfig: threshold(3) }).where(eq(schema.monitors.id, monitorId));
    await passes(2);
    await alert("monitor_failure", minutes(0));
    expect((await incidents())[0].status).toBe("triggered");
  });

  it("resolves once the monitor passed the threshold in a row, since the signal was already spent", async () => {
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutes(5), alertConfig: threshold(3) }).where(eq(schema.monitors.id, monitorId));
    await passes(3);
    expect(await alert("monitor_failure", minutes(0))).toMatchObject({ skipped: true, reason: "recovered_before_triage" });
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("reads a multi-location monitor's aggregated pass count, bounded by the check cycles since it came up", async () => {
    const config = (count: number) => ({ locationConfig: { enabled: true, locations: ["us-east", "eu-central"] }, aggregatedAlertState: { consecutiveSuccessCount: count } }) as never;
    const cycle = (group: string, at: Date) =>
      mockDatabase.insert(schema.monitorResults).values(
        (["us-east", "eu-central"] as const).map((location) => ({ monitorId, location, executionGroupId: group, checkedAt: at, status: "up" as const, isUp: true, consecutiveSuccessCount: 5 })),
      );
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutes(5), alertConfig: threshold(2), config: config(1) }).where(eq(schema.monitors.id, monitorId));
    await cycle("g1", minutes(5)); // a per-location row's own count does not count for a multi-location monitor
    await alert("monitor_failure", minutes(0));
    expect((await incidents())[0].status).toBe("triggered");
    // A count kept from before this recovery (10) is bounded by the one cycle run since the monitor came up.
    await mockDatabase.update(schema.monitors).set({ config: config(10) }).where(eq(schema.monitors.id, monitorId));
    await alert("monitor_failure", minutes(1));
    expect((await incidents())[0].status).toBe("triggered");
    await cycle("g2", minutes(6));
    await alert("monitor_failure", minutes(2));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("reads the aggregated pass count of a monitor that runs in the default regions, without a location config", async () => {
    const config = (count: number) => ({ aggregatedAlertState: { consecutiveSuccessCount: count } }) as never;
    const cycle = (group: string, at: Date) =>
      mockDatabase.insert(schema.monitorResults).values(
        (["us-east", "eu-central"] as const).map((location) => ({ monitorId, location, executionGroupId: group, checkedAt: at, status: "up" as const, isUp: true, consecutiveSuccessCount: 5 })),
      );
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutes(5), alertConfig: threshold(2), config: config(1) }).where(eq(schema.monitors.id, monitorId));
    await cycle("g1", minutes(5));
    await alert("monitor_failure", minutes(0));
    expect((await incidents())[0].status).toBe("triggered");
    await mockDatabase.update(schema.monitors).set({ config: config(2) }).where(eq(schema.monitors.id, monitorId));
    await cycle("g2", minutes(6));
    await alert("monitor_failure", minutes(1));
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("reads the aggregated pass count while only one default region of the next cycle has reported", async () => {
    await mockDatabase
      .update(schema.monitors)
      .set({ status: "up", lastStatusChangeAt: minutes(5), alertConfig: threshold(2), config: { aggregatedAlertState: { consecutiveSuccessCount: 1 } } as never })
      .where(eq(schema.monitors.id, monitorId));
    const cycle = (id: string, at: Date, status: "open" | "closed", locations: string[]) => [
      mockDatabase.insert(schema.monitorCycles).values({ id, monitorId, scheduledFor: at, deadlineAt: at, expectedLocations: ["us-east", "eu-central"], strategy: "majority", threshold: 50, status }),
      mockDatabase.insert(schema.monitorResults).values(
        locations.map((location) => ({ monitorId, location, executionGroupId: id, checkedAt: at, status: "up" as const, isUp: true, consecutiveSuccessCount: 2 })) as never,
      ),
    ];
    for (const insert of [...cycle("c1", minutes(5), "closed", ["us-east", "eu-central"]), ...cycle("c2", minutes(6), "open", ["us-east"])]) await insert;
    await alert("monitor_failure", minutes(0));
    expect((await incidents())[0].status).toBe("triggered");
  });

  it("resolves a job only when its last N runs since the failure all passed", async () => {
    await mockDatabase.update(schema.jobs).set({ alertConfig: threshold(2) } as never).where(eq(schema.jobs.id, jobId));
    await mockDatabase.insert(schema.runs).values({ jobId, projectId, status: "passed", completedAt: minutes(6) } as never);
    await alert("job_failed", minutes(0), { job: true });
    expect((await incidents())[0].status).toBe("triggered");
    await mockDatabase.insert(schema.runs).values({ jobId, projectId, status: "passed", completedAt: minutes(7) } as never);
    await alert("job_failed", minutes(1), { job: true });
    expect((await incidents())[0].status).toBe("resolved");
  });
});

it("never triages a resolved incident when a deferred failure job is retried after the resolve (INC-2)", async () => {
  process.env.SRE_AUTOMATION_ENABLED = "true";
  jest.mocked(startSreIncidentTriage).mockResolvedValue({ success: false, status: 409, reason: "org_concurrency_limit", error: "busy" } as never);
  const [row] = await mockDatabase
    .insert(schema.alertHistory)
    .values({ projectId, message: "down", type: "monitor_failure", target: "Checkout API", targetType: "monitor", monitorId, provider: "slack", status: "sent", sentAt: minutes(0) })
    .returning();
  expect(await processSreBackgroundAlertTriageJob({ alertHistoryId: row.id })).toMatchObject({ skipped: true, reason: "org_concurrency_limit" });
  await alert("monitor_recovery", minutes(5));
  const before = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.organizationId, orgId));
  const timelineBefore = await states(before[0].id);

  expect(await processSreBackgroundAlertTriageJob({ alertHistoryId: row.id })).toMatchObject({ skipped: true, reason: "resolved_incident" });
  expect(startSreIncidentTriage).toHaveBeenCalledTimes(1);
  const after = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.organizationId, orgId));
  expect(after).toEqual(before);
  expect(await states(before[0].id)).toEqual(timelineBefore);
});

it("skips a queued failure for a paused or disabled monitor, but still resolves on its recovery (INC-3)", async () => {
  await alert("monitor_failure", minutes(0));
  await mockDatabase.update(schema.monitors).set({ status: "paused" }).where(eq(schema.monitors.id, monitorId));
  expect(await alert("monitor_failure", minutes(2))).toMatchObject({ skipped: true, reason: "source_paused" });
  await alert("monitor_recovery", minutes(5));
  expect((await incidents()).map((r) => r.status)).toEqual(["resolved"]);

  await mockDatabase.update(schema.monitors).set({ status: "down", enabled: false }).where(eq(schema.monitors.id, monitorId));
  expect(await alert("monitor_failure", minutes(60))).toMatchObject({ skipped: true, reason: "source_paused" });
  expect(await incidents()).toHaveLength(1);
});

it.each([
  ["firing", 1],
  ["resolved", 2],
] as const)("a job grouped into another check's incident, whose own alert is %s, then times out: %i open incident(s)", async (status, expected) => {
  await alert("monitor_failure", minutes(0));
  const [incident] = await incidents();
  await mockDatabase.insert(schema.sreAlertEvents).values({
    organizationId: orgId, projectId, sourceType: "job", sourceId: jobId, title: "Nightly export: Job failed", dedupKey: `job:${jobId}:job_failed`, fingerprintHash: "nightly", status, firedAt: minutes(1),
  } as never);
  const [jobAlert] = await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.sourceId, jobId));
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: jobAlert.id, role: "related", createdAt: minutes(1) } as never);
  await alert("job_timeout", minutes(90), { job: true });
  expect(await incidents()).toHaveLength(expected);
});

it("sets severity by alert type only, and raises it when a more severe alert joins (INC-8)", async () => {
  await alert("job_failed", minutes(0), { job: true, message: "a critical sev1 export failed" });
  const [opened] = await incidents();
  expect(opened.severity).toBe("sev2");
  await alert("job_timeout", minutes(2), { job: true });
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0].severity).toBe("sev1");
  const edits = await mockDatabase
    .select({ data: schema.sreIncidentTimelineEvents.eventData, actor: schema.sreIncidentTimelineEvents.actorType })
    .from(schema.sreIncidentTimelineEvents)
    .where(eq(schema.sreIncidentTimelineEvents.incidentId, opened.id));
  expect(edits.filter((e) => (e.data as { state?: string }).state === "incident_updated")).toEqual([
    { actor: "system", data: expect.objectContaining({ previous: { severity: "sev2" }, current: { severity: "sev1" } }) },
  ]);
  // A less severe alert never lowers it.
  await alert("job_failed", minutes(4), { job: true });
  expect((await incidents())[0].severity).toBe("sev1");
});

it("counts alerts and measures the outage per open period after a reopen (INC-9)", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_failure", minutes(2));
  await alert("monitor_recovery", minutes(10));
  const [first] = await incidents();
  // The first open period started long ago.
  await mockDatabase.update(schema.sreIncidents).set({ createdAt: new Date(base - 3 * 60 * 60_000) }).where(eq(schema.sreIncidents.id, first.id));
  await alert("monitor_failure", minutes(20));
  const alertCount = async () =>
    (await mockDatabase.select({ alertCount: schema.sreIncidents.alertCount }).from(schema.sreIncidents).where(eq(schema.sreIncidents.id, first.id)))[0].alertCount;
  expect(await alertCount()).toBe(1);
  // A late failure from the closed period does not count in the new one; a new failure does.
  await alert("monitor_failure", minutes(1));
  expect(await alertCount()).toBe(1);
  await alert("monitor_failure", minutes(22));
  expect(await alertCount()).toBe(2);
  await alert("monitor_recovery", minutes(30));
  const [row] = await incidents();
  expect(row.status).toBe("resolved");
  expect(row.resolutionSummary).not.toMatch(/\dh/);
});

it("never auto-resolves an SSL expiry incident from an up/down recovery", async () => {
  await alert("ssl_expiring", minutes(0));
  await alert("monitor_recovery", minutes(5));
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0].status).not.toBe("resolved");
});

it("respects the monitor's incident settings", async () => {
  await mockDatabase
    .update(schema.monitors)
    .set({ alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true, failureThreshold: 1, recoveryThreshold: 1, incidentEnabled: false } })
    .where(eq(schema.monitors.id, monitorId));
  expect(await alert("monitor_failure", minutes(0))).toMatchObject({ skipped: true, reason: "incident_disabled" });
  expect(await incidents()).toHaveLength(0);

  await mockDatabase
    .update(schema.monitors)
    .set({ alertConfig: { enabled: true, notificationProviders: [], alertOnFailure: true, failureThreshold: 1, recoveryThreshold: 1, incidentSeverity: "sev1", autoResolveIncident: false } })
    .where(eq(schema.monitors.id, monitorId));
  await alert("monitor_failure", minutes(1));
  await alert("monitor_recovery", minutes(5));
  const [row] = await incidents();
  expect(row.severity).toBe("sev1");
  expect(row.status).toBe("triggered");
  expect(await states(row.id)).toContain("recovered");
});

it("drops a monitor failure that fired inside a maintenance window, judged at its fire time", async () => {
  // Project-wide window from minute 2 until after now, so every alert below is processed while it is active.
  await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
    VALUES (uuidv7(), ${orgId}, ${projectId}, 'Deploy', 'project', 'once', 'UTC', '00:00', 60, '2026-01-01', ${minutes(2).toISOString()}::timestamptz, now() + interval '10 minutes')`;

  expect(await alert("monitor_failure", minutes(5))).toMatchObject({ success: true, skipped: true, reason: "in_maintenance" });
  expect(await incidents()).toHaveLength(0);
  expect(await mockDatabase.select().from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.organizationId, orgId))).toHaveLength(0);

  // Fired before the window opened and handled late: still opens its incident.
  await alert("monitor_failure", minutes(0));
  expect(await incidents()).toMatchObject([{ status: "triggered" }]);

  // A recovery inside the window still resolves it.
  await alert("monitor_recovery", minutes(8));
  expect(await incidents()).toMatchObject([{ status: "resolved" }]);

  // Job failures are not covered by monitor maintenance.
  await alert("job_failed", minutes(9), { job: true });
  expect(await incidents()).toHaveLength(2);
});

it("opens and auto-resolves job incidents", async () => {
  await alert("job_failed", minutes(0), { job: true });
  await alert("job_success", minutes(30), { job: true });
  const [row] = await incidents();
  expect(row.status).toBe("resolved");
});

it("links a new monitor incident to the open automatic status update for its component", async () => {
  const [page] = await mockDatabase
    .insert(schema.statusPages)
    .values({ organizationId: orgId, projectId, name: "Status", subdomain: randomUUID().replaceAll("-", ""), status: "published" })
    .returning();
  const [component] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: page.id, name: "Checkout" }).returning();
  await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: component.id, monitorId });
  const [statusIncident] = await mockDatabase
    .insert(schema.incidents)
    .values({ statusPageId: page.id, name: "Checkout down", status: "investigating", impact: "major", sourceComponentId: component.id } as never)
    .returning();

  const expectLinked = async (statusIncidentId: string) => {
    const [row] = await incidents();
    const [sre] = await mockDatabase.select({ link: schema.sreIncidents.statusPageIncidentId }).from(schema.sreIncidents).where(eq(schema.sreIncidents.id, row.id));
    const [pub] = await mockDatabase.select({ link: schema.incidents.sreIncidentId }).from(schema.incidents).where(eq(schema.incidents.id, statusIncidentId));
    expect(sre.link).toBe(statusIncidentId);
    expect(pub.link).toBe(row.id);
  };
  await alert("monitor_failure", minutes(0));
  await expectLinked(statusIncident.id);

  // The failure returns and reopens the incident: the outage the page has posted meanwhile belongs to it too.
  await alert("monitor_recovery", minutes(10));
  await mockDatabase.update(schema.incidents).set({ status: "resolved" }).where(eq(schema.incidents.id, statusIncident.id));
  await mockDatabase.update(schema.sreIncidents).set({ statusPageIncidentId: null });
  const [again] = await mockDatabase
    .insert(schema.incidents)
    .values({ statusPageId: page.id, name: "Checkout down", status: "investigating", impact: "major", sourceComponentId: component.id } as never)
    .returning();
  await alert("monitor_failure", minutes(20));
  expect(await incidents()).toEqual([expect.objectContaining({ status: "triggered" })]);
  await expectLinked(again.id);
});

it("opens one incident when a failure is delivered to several channels", async () => {
  await alert("monitor_failure", minutes(0), { provider: "slack" });
  // Webhook deliveries carry a channel correlation key without the alert type.
  await alert("monitor_failure", minutes(0), { provider: "webhook", dedupKey: `monitor:${monitorId}` });
  expect(await incidents()).toHaveLength(1);
  await alert("monitor_recovery", minutes(5), { provider: "webhook", dedupKey: `monitor:${monitorId}` });
  expect((await incidents()).map((r) => r.status)).toEqual(["resolved"]);
});

it("joins an incident opened under the old webhook identity instead of opening a second one", async () => {
  // Seed an open incident created before identities moved to source + type.
  const [incident] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: orgId, projectId, incidentNumber: 1, title: "Checkout API: Monitor Failure", severity: "sev2", status: "triggered", acknowledgedAt: minutes(1) })
    .returning();
  const [legacyEvent] = await mockDatabase
    .insert(schema.sreAlertEvents)
    .values({
      organizationId: orgId,
      projectId,
      fingerprintHash: randomUUID(),
      dedupKey: `monitor:${monitorId}`,
      severity: "sev2",
      status: "firing",
      sourceType: "monitor",
      sourceId: monitorId,
      title: "Checkout API: Monitor Failure",
      firedAt: minutes(0),
    })
    .returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: legacyEvent.id, role: "trigger" });

  await alert("monitor_failure", minutes(5));
  expect(await incidents()).toHaveLength(1);

  // Acknowledged, so recovery leaves a note; it must still find the legacy incident by title.
  await alert("monitor_recovery", minutes(10));
  expect(await states(incident.id)).toContain("recovered");
});

it("resolves the firing alert events on recovery so the service firing count falls", async () => {
  const firing = () =>
    mockDatabase
      .select({ status: schema.sreAlertEvents.status, resolvedAt: schema.sreAlertEvents.resolvedAt })
      .from(schema.sreAlertEvents)
      .where(eq(schema.sreAlertEvents.organizationId, orgId));
  await alert("monitor_failure", minutes(0));
  expect((await firing()).map((r) => r.status)).toEqual(["firing"]);
  await alert("monitor_recovery", minutes(10));
  const [row] = await firing();
  expect(row.status).toBe("resolved");
  expect(row.resolvedAt).toEqual(minutes(10));
  // A relapse re-fires the same event.
  await alert("monitor_failure", minutes(12));
  expect((await firing()).map((r) => r.status)).toEqual(["firing"]);
});

it("leaves the alert firing when the recovery is older than the latest failure", async () => {
  await alert("monitor_failure", minutes(12));
  await alert("monitor_recovery", minutes(10));
  const rows = await mockDatabase.select({ status: schema.sreAlertEvents.status }).from(schema.sreAlertEvents);
  expect(rows.map((r) => r.status)).toEqual(["firing"]);
});

it("a person's resolve takes the organization lock first, so alert processing cannot deadlock with it", async () => {
  await alert("ssl_expiring", minutes(0)); // an alert type the resolve also ends, so it locks the alert row
  const [row] = await incidents();
  // Alert processing as it runs: the organization lock, then the alert row, then the incident row.
  let resolving: Promise<unknown> | undefined;
  await mockDatabase.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${orgId}))`);
    await tx.select().from(schema.sreAlertEvents).for("update");
    resolving = resolveIncident({ organizationId: orgId, projectId, userId, source: "app" } as never, row.id, "Fixed");
    resolving.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Without the shared lock the resolve already holds this row and waits for the alert row: a deadlock.
    await tx.execute(sql`set local lock_timeout = '500ms'`);
    await tx.update(schema.sreIncidents).set({ alertCount: 2 }).where(eq(schema.sreIncidents.id, row.id));
  });
  expect(await resolving).toMatchObject({ ok: true, changed: true });
});

it("records a skipped AI triage once per open period, also when two writers race (INC-6)", async () => {
  await alert("monitor_failure", minutes(0));
  const [row] = await incidents();
  const skips = async () => (await states(row.id)).filter((state) => state === "triage_skipped");
  await Promise.all([recordTriageSkipped(row.id, "daily_limit"), recordTriageSkipped(row.id, "daily_limit")]);
  await recordTriageSkipped(row.id, "ai_not_configured");
  expect(await skips()).toHaveLength(1);
  // A reopened incident is a new open period: it says why it got no triage either.
  await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: new Date(Date.now() + 1000) }).where(eq(schema.sreIncidents.id, row.id));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await recordTriageSkipped(row.id, "daily_limit");
  expect(await skips()).toHaveLength(2);
});

it.each([
  ["daily_limit", /Daily AI usage limit/],
  ["daily_limit_unavailable", /could not be checked/],
  ["org_concurrency_limit", /Too many AI runs/],
  ["ai_not_configured", /No AI provider/],
  ["billing", /spending cap/],
  ["subscription_required", /subscription is required/],
  ["disabled", null],
  ["already_investigated", null],
  [undefined, null],
])("records a refused automatic investigation: %s", async (reason, comment) => {
  await alert("monitor_failure", minutes(0));
  const [row] = await incidents();
  await recordAutoInvestigationRefused(row.id, { reason, message: reason === "billing" ? "Your organization has reached its spending cap." : undefined });
  const events = (await mockDatabase.select().from(schema.sreIncidentTimelineEvents))
    .map((event) => event.eventData as { state?: string; comment?: string })
    .filter((data) => data.state === "triage_skipped");
  expect(events).toEqual(comment ? [expect.objectContaining({ comment: expect.stringMatching(comment) })] : []);
});

it("gives the skip reason only for the current open period and only while no AI run started in it", async () => {
  await alert("monitor_failure", minutes(0));
  const { sreIncidents, sreInvestigationRuns } = schema;
  const reason = async () => getTriageSkippedReason((await mockDatabase.select().from(sreIncidents))[0]);
  expect(await reason()).toBeNull();
  const [{ id }] = await incidents();
  await recordTriageSkipped(id, "daily_limit");
  expect(await reason()).toMatch(/Daily AI usage limit/);

  const [run] = await mockDatabase
    .insert(sreInvestigationRuns)
    .values({ organizationId: orgId, projectId, incidentId: id, agentType: "triage", status: "running", modelId: "test" })
    .returning();
  expect(await reason()).toBeNull();
  await mockDatabase.update(sreInvestigationRuns).set({ status: "failed" }).where(eq(sreInvestigationRuns.id, run.id));
  expect(await reason()).toBeNull();

  // An evidence brief is not the automatic analysis.
  await mockDatabase.update(sreInvestigationRuns).set({ agentType: "sre_ai" }).where(eq(sreInvestigationRuns.id, run.id));
  expect(await reason()).toMatch(/Daily AI usage limit/);
  await mockDatabase.update(sreIncidents).set({ status: "resolved" });
  expect(await reason()).toBeNull();
  await mockDatabase.update(sreIncidents).set({ status: "triggered", reopenedAt: new Date(Date.now() + 1000) });
  expect(await reason()).toBeNull();
});

it("does not count an alert again when its deferred job is replayed after a newer alert", async () => {
  await alert("monitor_failure", minutes(0));
  await alert("monitor_failure", minutes(5));
  const count = async () => (await mockDatabase.select({ count: schema.sreIncidents.alertCount }).from(schema.sreIncidents))[0].count;
  expect(await count()).toBe(2);
  const [first] = await mockDatabase.select({ id: schema.alertHistory.id }).from(schema.alertHistory).orderBy(asc(schema.alertHistory.sentAt)).limit(1);
  for (let i = 0; i < 3; i += 1) await processSreBackgroundAlertTriageJob({ alertHistoryId: first.id }, { deferredReplay: true });
  expect(await count()).toBe(2);
});

it("does not count the alert that reopened an incident again when its deferred job is replayed after a newer alert", async () => {
  await alert("job_failed", minutes(0), { job: true });
  await alert("job_success", minutes(3), { job: true });
  await alert("job_timeout", minutes(8), { job: true }); // another alert type: it reopens the incident but is not linked to it
  await alert("job_failed", minutes(12), { job: true });
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(await states(rows[0].id)).toContain("reopened");
  const count = async () => (await mockDatabase.select({ count: schema.sreIncidents.alertCount }).from(schema.sreIncidents))[0].count;
  const before = await count();
  const [reopening] = await mockDatabase.select({ id: schema.alertHistory.id }).from(schema.alertHistory).where(eq(schema.alertHistory.sentAt, minutes(8)));
  for (let i = 0; i < 3; i += 1) await processSreBackgroundAlertTriageJob({ alertHistoryId: reopening.id }, { deferredReplay: true });
  expect(await count()).toBe(before);
});

it("does not write a deferred job's give-up note on an incident that reopened while it waited", async () => {
  await alert("monitor_failure", minutes(0));
  const [row] = await incidents();
  const skips = async () => (await states(row.id)).filter((state) => state === "triage_skipped");
  const reopenedAt = new Date();
  await mockDatabase.update(schema.sreIncidents).set({ reopenedAt }).where(eq(schema.sreIncidents.id, row.id));
  // Blocked in the closed open period: the reopening alert's own job still decides this one.
  expect(await recordTriageSkipped(row.id, "org_concurrency_limit", { blockedSince: new Date(reopenedAt.getTime() - 1000) })).toBe(true);
  expect(await skips()).toHaveLength(0);
  expect(await recordTriageSkipped(row.id, "org_concurrency_limit", { blockedSince: new Date(reopenedAt.getTime() + 1000) })).toBe(true);
  expect(await skips()).toHaveLength(1);
});

it("raises severity when a more severe failure reopens an incident (INC-8)", async () => {
  await alert("job_failed", minutes(0), { job: true });
  await alert("job_success", minutes(10), { job: true });
  expect((await incidents())[0]).toMatchObject({ status: "resolved", severity: "sev2" });
  await alert("job_timeout", minutes(15), { job: true });
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: "triggered", severity: "sev1" });
});

it("does not raise a reopened incident's severity for a late alert from the closed open period (INC-8)", async () => {
  await alert("job_failed", minutes(0), { job: true });
  await alert("job_success", minutes(10), { job: true });
  await alert("job_failed", minutes(15), { job: true }); // reopens at SEV2
  expect((await incidents())[0]).toMatchObject({ status: "triggered", severity: "sev2" });
  await alert("job_timeout", minutes(5), { job: true }); // fired before the previous resolve: the closed period's alert
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0].severity).toBe("sev2");
});

it("raises a declared incident's severity when a more severe alert of a listed monitor joins it (INC-8)", async () => {
  const [declared] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: orgId, projectId, incidentNumber: 1, title: "Checkout slow", severity: "sev3", status: "triggered", createdByUserId: userId })
    .returning();
  await mockDatabase.insert(schema.sreIncidentResources).values({ incidentId: declared.id, resourceType: "monitor", resourceId: monitorId } as never);
  await alert("monitor_failure", minutes(0));
  const rows = await incidents();
  expect(rows).toHaveLength(1);
  expect(rows[0].severity).toBe("sev2");
});

it("opens on the service the monitor watches, not on one that only depends on it", async () => {
  const [search, payments] = await mockDatabase
    .insert(schema.sreServices)
    .values(["Search", "Payments"].map((serviceName) => ({ organizationId: orgId, projectId, name: serviceName, slug: serviceName.toLowerCase(), status: "active" as const })))
    .returning({ id: schema.sreServices.id });
  // Linked to the dependent service first, so the order of the rows alone would pick it.
  await mockDatabase.insert(schema.sreServiceResources).values({ serviceId: search.id, resourceType: "monitor", resourceId: monitorId, relationship: "depends_on" });
  await mockDatabase.insert(schema.sreServiceResources).values({ serviceId: payments.id, resourceType: "monitor", resourceId: monitorId, relationship: "monitors" });
  await alert("monitor_failure", minutes(0));
  const [row] = await mockDatabase.select({ serviceId: schema.sreIncidents.primaryServiceId }).from(schema.sreIncidents);
  expect(row.serviceId).toBe(payments.id);
});

describe("automatic triage that keeps failing", () => {
  let starts = 0;
  beforeEach(() => {
    process.env.SRE_AUTOMATION_ENABLED = "true";
    starts = 0;
    jest.mocked(completeSreIncidentTriage).mockResolvedValue(undefined as never);
    jest.mocked(startSreIncidentTriage).mockImplementation((async (input: { incidentId: string }) => {
      starts++;
      const [run] = await mockDatabase
        .insert(schema.sreInvestigationRuns)
        .values({ organizationId: orgId, projectId, incidentId: input.incidentId, agentType: "triage", status: "failed", modelId: "m", origin: "auto" })
        .returning();
      return { success: true, investigationRunId: run.id, run, incident: {}, startedAt: Date.now() };
    }) as never);
  });
  afterEach(() => jest.mocked(startSreIncidentTriage).mockReset());

  it.each([false, true])("stops after three attempts per incident and says so once (project opt-in: %s)", async (optIn) => {
    if (optIn) {
      await mockDatabase.insert(schema.notificationPolicies).values({ organizationId: orgId, projectId, autoInvestigateOnOpen: true, autoInvestigateEnabledAt: new Date(Date.now() - 86_400_000) } as never);
      await mockDatabase.update(schema.monitors).set({ alertConfig: { enabled: true, incidentSeverity: "sev4" } as never }).where(eq(schema.monitors.id, monitorId));
    }
    for (let i = 0; i < 6; i++) await alert("monitor_failure", minutes(i));
    const [only, ...others] = await incidents();
    expect(others).toEqual([]);
    expect(starts).toBe(3);
    expect((await states(only.id)).filter((state) => state === "triage_skipped")).toHaveLength(1);
  });
});

it.each([
  ["monitor", "monitor_failure"],
  ["job", "job_failed"],
] as const)("opens nothing for a %s that is being deleted while its alert is processed", async (kind, type) => {
  const id = kind === "monitor" ? monitorId : jobId;
  const [row] = await mockDatabase
    .insert(schema.alertHistory)
    .values({ projectId, message: "down", type, target: "Checkout", targetType: kind, monitorId: kind === "monitor" ? id : null, jobId: kind === "job" ? id : null, provider: "slack", status: "sent", sentAt: minutes(0) })
    .returning();
  let commit = () => {};
  const processing = new Promise<void>((resolve) => { commit = resolve; });
  let flag = () => {};
  const flagged = new Promise<void>((resolve) => { flag = resolve; });
  const deletion = client.begin(async (tx) => {
    await tx`SELECT id FROM ${tx(`${kind}s`)} WHERE id = ${id} FOR UPDATE`;
    await tx`UPDATE ${tx(`${kind}s`)} SET deleting_at = now() WHERE id = ${id}`;
    flag();
    await processing;
  });
  await flagged;
  const processed = processSreBackgroundAlertTriageJob({ alertHistoryId: row.id });
  await new Promise((resolve) => setTimeout(resolve, 300));
  commit();
  await deletion;
  expect(await processed).toEqual({ success: true, skipped: true, reason: "alert_not_found" });
  expect(await incidents()).toEqual([]);
  expect(await mockDatabase.select().from(schema.sreAlertEvents)).toEqual([]);
});
