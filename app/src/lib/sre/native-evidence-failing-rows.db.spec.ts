/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));

import { listStoredSreEvidence } from "@/sre/tools/evidence-tools";
import { persistNativeEvidence } from "./evidence-brief-orchestrator";
import { collectNativeEvidence } from "./native-evidence-collector";

const execFileAsync = promisify(execFile);
const dbName = `failing_evidence_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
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
}, 120000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

/** An open incident with one alert that fired two hours ago for the given source. */
async function incidentFor(source: "monitor" | "job", create: (scope: { organizationId: string; projectId: string }) => Promise<string>) {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const scope = { organizationId: org.id, projectId: project.id };
  const sourceId = await create(scope);
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({ ...scope, incidentNumber: 1, title: "Checkout failed", severity: "sev2", status: "triggered", createdAt: minutesAgo(120) }).returning();
  const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({
    ...scope, sourceType: source, sourceId, title: "Checkout failed", severity: "sev2", status: "firing", fingerprintHash: "f".repeat(64), dedupKey: "down", firedAt: minutesAgo(120),
  }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: alert.id, role: "trigger" });
  return { scope: { ...scope, incidentId: incident.id }, sourceId };
}

it.each([
  ["8 later passes", 8],
  ["2 later passes", 2],
])("cites the job run that raised the alert after %s", async (_name, later) => {
  const { scope, sourceId } = await incidentFor("job", async (owner) => (await mockDatabase.insert(schema.jobs).values({ ...owner, name: "Checkout" }).returning())[0].id);
  const run = (at: number, status: "failed" | "passed", errorDetails?: string) => ({ jobId: sourceId, projectId: scope.projectId, status, trigger: "schedule" as const, errorDetails, createdAt: minutesAgo(at), startedAt: minutesAgo(at), completedAt: minutesAgo(at) });
  const [failing] = await mockDatabase.insert(schema.runs).values(run(120, "failed", "expect(total).toBe(42)") as never).returning();
  await mockDatabase.insert(schema.runs).values(Array.from({ length: later }, (_, i) => run(110 - i * 5, "passed")) as never);

  const { evidence } = (await collectNativeEvidence(scope))!;
  expect(evidence.map((e) => e.citationQuery)).toContain(`runs.id = ${failing.id}`);
});

it.each([
  ["recovered 1 minute later", 10],
  ["was checked only twice more", 2],
])("cites the failing check that raised the alert when the monitor %s", async (_name, later) => {
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id);
  const result = (at: number, isUp: boolean) => ({ monitorId: sourceId, checkedAt: minutesAgo(at), status: isUp ? "up" : "down", isUp, details: isUp ? {} : { errorMessage: "HTTP 503" } });
  const [failing] = await mockDatabase.insert(schema.monitorResults).values(result(120, false) as never).returning();
  await mockDatabase.insert(schema.monitorResults).values(Array.from({ length: later }, (_, i) => result(119.5 - i, true)) as never);

  const { evidence } = (await collectNativeEvidence(scope))!;
  expect(evidence.some((e) => e.title.startsWith("Monitor result: up"))).toBe(true);
  expect(evidence.map((e) => e.citationQuery)).toContain(`monitor_results.id = ${failing.id}`);
});

// 8: what the investigation puts in the prompt (investigation-runner.ts). 10: the default of the listNativeEvidence tool.
it.each([8, 10])("gives the model the failing check or its alert in the first %i items when 9 checks passed after it", async (limit) => {
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up", lastCheckAt: minutesAgo(1) }).returning())[0].id);
  const result = (at: number, isUp: boolean) => ({ monitorId: sourceId, checkedAt: minutesAgo(at), status: isUp ? "up" : "down", isUp, details: isUp ? {} : { errorMessage: "HTTP 503" } });
  const [failing] = await mockDatabase.insert(schema.monitorResults).values(result(120, false) as never).returning();
  await mockDatabase.insert(schema.monitorResults).values(Array.from({ length: 9 }, (_, i) => result(119 - i, true)) as never);

  const isFailure = (row: { citationQuery: string | null }) => row.citationQuery === `monitor_results.id = ${failing.id}` || Boolean(row.citationQuery?.startsWith("sre_alert_events.id"));
  const { rows } = await persistNativeEvidence({ ...scope, userId: null });
  expect(rows.filter(isFailure)).toHaveLength(2);
  const shown = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit });
  expect(shown).toHaveLength(limit);
  expect(shown.filter(isFailure)).not.toHaveLength(0);
});

describe("runs around an alert", () => {
  const jobIncident = () => incidentFor("job", async (owner) => (await mockDatabase.insert(schema.jobs).values({ ...owner, name: "Load", jobType: "k6" }).returning())[0].id);
  const addRuns = (incident: Awaited<ReturnType<typeof jobIncident>>, rows: Array<{ created: number; completed?: number; status: "failed" | "passed" }>) =>
    mockDatabase.insert(schema.runs).values(rows.map(({ created, completed = created, status }) => ({
      jobId: incident.sourceId, projectId: incident.scope.projectId, status, trigger: "schedule" as const, createdAt: minutesAgo(created), startedAt: minutesAgo(created), completedAt: minutesAgo(completed),
    }))).returning();
  const citations = async (scope: Parameters<typeof collectNativeEvidence>[0], table: string) =>
    (await collectNativeEvidence(scope))!.evidence.map((e) => e.citationQuery).filter((query) => query.startsWith(`${table}.id`));

  it("shows the failing run even when it started before the window, and no other run from outside it", async () => {
    const incident = await jobIncident();
    // The alert fired 120 minutes ago, so the window starts 240 minutes ago.
    const [longRun] = await addRuns(incident, [{ created: 300, completed: 120, status: "failed" }]);
    await addRuns(incident, [{ created: 310, status: "passed" }, { created: 60, status: "passed" }]);
    const inside = await addRuns(incident, Array.from({ length: 9 }, (_, i) => ({ created: 230 - i * 10, status: "passed" as const })));
    const shown = await citations(incident.scope, "runs");
    expect(shown).toEqual([longRun, ...inside.reverse().slice(0, 7)].map((run) => `runs.id = ${run.id}`));
  });

  it("puts the failure nearest the alert before other failures, then the newest runs", async () => {
    const incident = await jobIncident();
    const [early, near, pass, newest] = await addRuns(incident, [
      { created: 200, status: "failed" }, { created: 121, status: "failed" }, { created: 150, status: "passed" }, { created: 115, status: "passed" },
    ]);
    expect(await citations(incident.scope, "runs")).toEqual([near, early, newest, pass].map((run) => `runs.id = ${run.id}`));
  });

  it("shows the k6 result of the failing run after 8 later passes", async () => {
    const incident = await jobIncident();
    const { organizationId, projectId } = incident.scope;
    const [failing] = await addRuns(incident, [{ created: 121, status: "failed" }]);
    const later = await addRuns(incident, Array.from({ length: 8 }, (_, i) => ({ created: 119 - i, status: "passed" as const })));
    const k6 = await mockDatabase.insert(schema.k6PerformanceRuns).values([failing, ...later].map((run) => ({
      organizationId, projectId, jobId: incident.sourceId, runId: run.id, status: run.status, thresholdsPassed: run.status === "passed", startedAt: run.startedAt, completedAt: run.completedAt,
    }))).returning();
    const shown = await citations(incident.scope, "k6_performance_runs");
    expect(shown).toHaveLength(5);
    expect(shown[0]).toBe(`k6_performance_runs.id = ${k6[0].id}`);
  });
});

it("shows the failing check of every source, however many checks another one failed", async () => {
  const monitor = (owner: { organizationId: string; projectId: string }, name: string) =>
    mockDatabase.insert(schema.monitors).values({ ...owner, name, type: "http_request", target: "https://example.com", status: "down" }).returning();
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await monitor(owner, "Noisy"))[0].id);
  const { incidentId, ...owner } = scope;
  const [quiet] = await monitor(owner, "Quiet");
  const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({
    ...owner, sourceType: "monitor", sourceId: quiet.id, title: "Quiet failed", severity: "sev2", status: "firing", fingerprintHash: "a".repeat(64), dedupKey: "quiet", firedAt: minutesAgo(200),
  }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId, alertEventId: alert.id, role: "related" });
  const failure = (monitorId: string, at: number) => ({ monitorId, checkedAt: minutesAgo(at), status: "down" as const, isUp: false });
  const [quietFailure] = await mockDatabase.insert(schema.monitorResults).values(failure(quiet.id, 200)).returning();
  await mockDatabase.insert(schema.monitorResults).values(Array.from({ length: 220 }, (_, i) => failure(sourceId, 199 - i / 4)));

  const { evidence } = (await collectNativeEvidence(scope))!;
  expect(evidence.map((e) => e.citationQuery)).toContain(`monitor_results.id = ${quietFailure.id}`);
});

it("leads the stored list with the deploy, the alert and the failure, and with the new outage after a reopen", async () => {
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id);
  const base = { ...scope, sourceType: "native" as const, sourceUri: `/monitors/${sourceId}` };
  const check = (title: string, at: number, up = false) => ({ ...base, title, evidenceType: "metric" as const, severity: up ? "sev4" : "sev2", confidence: "0.75", citationQuery: `monitor_results.id = ${randomUUID()}`, observedAt: minutesAgo(at) });
  await mockDatabase.insert(schema.sreEvidenceItems).values([
    { ...base, title: "deploy", evidenceType: "deployment", confidence: "0.8", citationQuery: "sre_service_deployments.id = 1", observedAt: minutesAgo(130) },
    { ...base, title: "alert", evidenceType: "event", severity: "sev2", confidence: "0.9", citationQuery: "sre_alert_events.id = 1", observedAt: minutesAgo(120) },
    check("old failure", 121), check("new failure", 11), check("pass 1", 9, true), check("pass 2", 8, true),
  ]);
  const titles = async () => (await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 5 })).map((row) => row.title);
  expect(await titles()).toEqual(["deploy", "alert", "old failure", "new failure", "pass 2"]);
  await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: minutesAgo(10) }).where(eq(schema.sreIncidents.id, scope.incidentId));
  expect(await titles()).toEqual(["deploy", "new failure", "alert", "old failure", "pass 2"]);
});

it("starts from the newest alert when an incident only has older alert records", async () => {
  const { scope, sourceId } = await incidentFor("job", async (owner) => (await mockDatabase.insert(schema.jobs).values({ ...owner, name: "Checkout" }).returning())[0].id);
  await mockDatabase.delete(schema.sreIncidentAlerts).where(eq(schema.sreIncidentAlerts.incidentId, scope.incidentId));
  const alerts = await mockDatabase.insert(schema.alertHistory).values([200, 120].map((at) => ({
    projectId: scope.projectId, jobId: sourceId, target: "Checkout", targetType: "job", type: "job_failed" as const, provider: "email", message: "failed", status: "sent" as const, sentAt: minutesAgo(at),
  }))).returning();
  await mockDatabase.insert(schema.sreIncidentTimelineEvents).values(alerts.map((alert) => ({
    incidentId: scope.incidentId, eventType: "state_change" as const, eventData: { alertHistoryId: alert.id }, actorType: "system" as const,
  })));
  const [, near] = await mockDatabase.insert(schema.runs).values([200, 121].map((at) => ({
    jobId: sourceId, projectId: scope.projectId, status: "failed" as const, trigger: "schedule" as const, createdAt: minutesAgo(at), completedAt: minutesAgo(at),
  }))).returning();

  const citations = (await collectNativeEvidence(scope))!.evidence.map((e) => e.citationQuery);
  expect(citations.filter((query) => query.startsWith("sre_alert_events.id"))).toEqual([alerts[1], alerts[0]].map((alert) => `sre_alert_events.id = ${alert.id}`));
  expect(citations.find((query) => query.startsWith("runs.id"))).toBe(`runs.id = ${near.id}`);
});
