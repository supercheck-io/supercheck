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
import { persistNativeEvidence, selectBriefEvidence } from "./evidence-brief-orchestrator";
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

  it("starts with the failure nearest the alert, also when that one ended just after it", async () => {
    const incident = await jobIncident();
    const [early, near] = await addRuns(incident, [{ created: 190, status: "failed" }, { created: 119, status: "failed" }]);
    expect(await citations(incident.scope, "runs")).toEqual([near, early].map((run) => `runs.id = ${run.id}`));
  });

  it("leaves out a run that started just after the alert but failed long after it", async () => {
    const incident = await jobIncident();
    await mockDatabase.update(schema.sreIncidents).set({ createdAt: minutesAgo(600) }).where(eq(schema.sreIncidents.id, incident.scope.incidentId));
    await mockDatabase.update(schema.sreAlertEvents).set({ firedAt: minutesAgo(600) }).where(eq(schema.sreAlertEvents.sourceId, incident.sourceId));
    const [pass] = await addRuns(incident, [{ created: 598, status: "passed" }, { created: 595, completed: 60, status: "failed" }]);
    expect(await citations(incident.scope, "runs")).toEqual([`runs.id = ${pass.id}`]);
  });

  it("does not show a failure of an earlier outage after a reopen", async () => {
    const incident = await jobIncident();
    await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: minutesAgo(30) }).where(eq(schema.sreIncidents.id, incident.scope.incidentId));
    await addRuns(incident, [{ created: 3 * 7 * 24 * 60, status: "failed" }, { created: 300, status: "failed" }]);
    const passes = await addRuns(incident, [{ created: 25, status: "passed" }, { created: 35, status: "passed" }]);
    expect(await citations(incident.scope, "runs")).toEqual(passes.map((run) => `runs.id = ${run.id}`));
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

it("leads the stored list with the deploy, the failure and its alert, and with the new outage after a reopen", async () => {
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id);
  const base = { ...scope, sourceType: "native" as const, sourceUri: `/monitors/${sourceId}` };
  const check = (title: string, at: number, up = false) => ({ ...base, title, evidenceType: "metric" as const, severity: up ? "sev4" : "sev2", confidence: "0.75", citationQuery: `monitor_results.id = ${randomUUID()}`, observedAt: minutesAgo(at) });
  await mockDatabase.insert(schema.sreEvidenceItems).values([
    { ...base, title: "deploy", evidenceType: "deployment", confidence: "0.8", citationQuery: "sre_service_deployments.id = 1", observedAt: minutesAgo(130) },
    { ...base, title: "alert", evidenceType: "event", severity: "sev2", confidence: "0.9", citationQuery: "sre_alert_events.id = 1", observedAt: minutesAgo(120) },
    check("old failure", 121), check("new failure", 11), check("pass 1", 9, true), check("pass 2", 8, true),
  ]);
  const titles = async () => (await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 5 })).map((row) => row.title);
  expect(await titles()).toEqual(["deploy", "old failure", "alert", "new failure", "pass 2"]);
  await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: minutesAgo(10) }).where(eq(schema.sreIncidents.id, scope.incidentId));
  expect(await titles()).toEqual(["deploy", "new failure", "alert", "old failure", "pass 2"]);
});

it("shows the checks of a reopened outage before the failures of the earlier one", async () => {
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id);
  const check = (title: string, at: number, severity: string) => ({ ...scope, sourceType: "native" as const, sourceUri: `/monitors/${sourceId}`, metadata: { monitorId: sourceId }, title, evidenceType: "metric" as const, severity, confidence: "0.75", citationQuery: `monitor_results.id = ${randomUUID()}`, observedAt: minutesAgo(at) });
  await mockDatabase.insert(schema.sreEvidenceItems).values([
    ...Array.from({ length: 10 }, (_, i) => check("old failure", 300 + i, "sev2")), check("before the reopen", 12, "sev4"), check("after the reopen", 5, "sev4"),
  ]);
  const titles = async () => (await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 4 })).map((row) => row.title);
  expect(await titles()).toEqual(Array(4).fill("old failure"));
  await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: minutesAgo(10) }).where(eq(schema.sreIncidents.id, scope.incidentId));
  expect(await titles()).toEqual(["after the reopen", "before the reopen", "old failure", "old failure"]);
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

it.each([
  ["recovered at once", false],
  ["is still failing", true],
])("keeps the older monitor's failure in the brief when the newer one %s", async (_name, stillFailing) => {
  const addMonitor = async (owner: { organizationId: string; projectId: string }, name: string) =>
    (await mockDatabase.insert(schema.monitors).values({ ...owner, name, type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id;
  const { scope, sourceId: newer } = await incidentFor("monitor", (owner) => addMonitor(owner, "Newer"));
  const { incidentId, ...owner } = scope;
  const older = await addMonitor(owner, "Older");
  const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({
    ...owner, sourceType: "monitor", sourceId: older, title: "Older failed", severity: "sev2", status: "firing", fingerprintHash: "b".repeat(64), dedupKey: "older", firedAt: minutesAgo(200),
  }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId, alertEventId: alert.id, role: "related" });
  const [service] = await mockDatabase.insert(schema.sreServices).values({ ...owner, name: "api" }).returning();
  await mockDatabase.update(schema.sreIncidents).set({ primaryServiceId: service.id }).where(eq(schema.sreIncidents.id, incidentId));
  await mockDatabase.insert(schema.sreServiceDeployments).values({ serviceId: service.id, projectId: owner.projectId, deployedAt: minutesAgo(130), source: "ci", version: "v2" });
  const result = (monitorId: string, at: number, isUp: boolean) => ({ monitorId, checkedAt: minutesAgo(at), status: isUp ? ("up" as const) : ("down" as const), isUp });
  const failures = await mockDatabase.insert(schema.monitorResults).values([result(newer, 120, false), result(older, 200, false)]).returning();
  await mockDatabase.insert(schema.monitorResults).values(Array.from({ length: 14 }, (_, i) => [result(newer, 119.5 - i / 2, !stillFailing), result(older, 199 - i, true)]).flat());

  const { rows } = await persistNativeEvidence({ ...scope, userId: null });
  // Connector evidence keeps 8 of the 20 places.
  const brief = selectBriefEvidence([...rows, ...Array.from({ length: 8 }, () => ({ ...rows[0], sourceType: "loki" as const }))]).filter((row) => row.sourceType === "native");
  expect(brief[0].evidenceType).toBe("deployment");
  expect(brief.map((row) => row.citationQuery)).toEqual(expect.arrayContaining(failures.map((failure) => `monitor_results.id = ${failure.id}`)));
  expect(brief.filter((row) => row.title.startsWith("Alert event"))).toHaveLength(2);
  const isPass = rows.map((row) => row.title.startsWith("Monitor result: up"));
  expect(isPass.indexOf(true)).toBeGreaterThan(rows.findLastIndex((row) => row.title.startsWith("Monitor result: down") || row.title.startsWith("Alert event")));
});

it("shows a failure of each of five monitors in the brief and in the stored list", async () => {
  const addMonitor = async (owner: { organizationId: string; projectId: string }, name: string) =>
    (await mockDatabase.insert(schema.monitors).values({ ...owner, name, type: "http_request", target: "https://example.com", status: "down" }).returning())[0].id;
  const { scope, sourceId } = await incidentFor("monitor", (owner) => addMonitor(owner, "M0"));
  const { incidentId, ...owner } = scope;
  const ids = [sourceId];
  for (let i = 1; i < 5; i += 1) {
    ids.push(await addMonitor(owner, `M${i}`));
    const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({
      ...owner, sourceType: "monitor", sourceId: ids[i], title: `M${i} failed`, severity: "sev2", status: "firing", fingerprintHash: `${i}`.repeat(64), dedupKey: `m${i}`, firedAt: minutesAgo(120 + i * 20),
    }).returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId, alertEventId: alert.id, role: "related" });
  }
  // The newest one keeps failing, the others failed once.
  await mockDatabase.insert(schema.monitorResults).values(ids.flatMap((monitorId, i) => Array.from({ length: i ? 1 : 10 }, (_, n) => ({ monitorId, checkedAt: new Date(minutesAgo(120 + i * 20 - n / 2).getTime() - 1000), status: "down" as const, isUp: false }))));

  const { rows } = await persistNativeEvidence({ ...scope, userId: null });
  const failing = (list: Array<{ sourceUri: string | null }>) => new Set(list.flatMap((row) => row.sourceUri?.match(/^\/monitors\/(.+)\?result=/)?.[1] ?? []));
  const brief = selectBriefEvidence([...rows, ...Array.from({ length: 8 }, () => ({ ...rows[0], sourceType: "loki" as const }))]).filter((row) => row.sourceType === "native");
  expect(failing(brief)).toEqual(new Set(ids));
  const stored = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 8 });
  expect(failing(stored)).toEqual(new Set(ids));
});

it("keeps the failure of an older monitor when six load tests of the incident failed too", async () => {
  const addJob = async (owner: { organizationId: string; projectId: string }) => (await mockDatabase.insert(schema.jobs).values({ ...owner, name: `Load ${randomUUID()}`, jobType: "k6" }).returning())[0].id;
  const { scope, sourceId } = await incidentFor("job", addJob);
  const { incidentId, ...owner } = scope;
  const link = async (sourceType: "job" | "monitor", id: string, n: number) => {
    const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({ ...owner, sourceType, sourceId: id, title: "Failed", severity: "sev2", status: "firing", fingerprintHash: `${n}`.repeat(64), dedupKey: `s${n}`, firedAt: minutesAgo(120 + n) }).returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId, alertEventId: alert.id, role: "related" });
  };
  const jobs = [sourceId];
  for (let n = 1; n < 6; n += 1) { jobs.push(await addJob(owner)); await link("job", jobs[n], n); }
  for (const [n, jobId] of jobs.entries()) {
    const at = minutesAgo(120 + n);
    const [run] = await mockDatabase.insert(schema.runs).values({ jobId, projectId: owner.projectId, status: "failed", trigger: "schedule", createdAt: at, startedAt: at, completedAt: at } as never).returning();
    await mockDatabase.insert(schema.k6PerformanceRuns).values({ ...owner, jobId, runId: run.id, status: "failed", thresholdsPassed: false, startedAt: at, completedAt: at });
  }
  const [monitor] = await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Older", type: "http_request", target: "https://example.com", status: "down" }).returning();
  await link("monitor", monitor.id, 9);
  const [failure] = await mockDatabase.insert(schema.monitorResults).values({ monitorId: monitor.id, checkedAt: minutesAgo(129), status: "down", isUp: false }).returning();

  const { rows } = await persistNativeEvidence({ ...scope, userId: null });
  const brief = selectBriefEvidence([...rows, ...Array.from({ length: 8 }, () => ({ ...rows[0], sourceType: "loki" as const }))]);
  expect(brief.map((row) => row.citationQuery)).toContain(`monitor_results.id = ${failure.id}`);
});

it("lists the failure of a monitor before its recovery when another monitor alerted later", async () => {
  const addMonitor = async (owner: { organizationId: string; projectId: string }) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id;
  const { scope, sourceId } = await incidentFor("monitor", addMonitor);
  const { incidentId, ...owner } = scope;
  const later = await addMonitor(owner);
  const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({ ...owner, sourceType: "monitor", sourceId: later, title: "Failed", severity: "sev2", status: "firing", fingerprintHash: "9".repeat(64), dedupKey: "later", firedAt: minutesAgo(115) }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId, alertEventId: alert.id, role: "related" });
  const result = (monitorId: string, at: number, isUp: boolean) => ({ monitorId, checkedAt: minutesAgo(at), status: isUp ? ("up" as const) : ("down" as const), isUp, isStatusChange: true });
  const failures = await mockDatabase.insert(schema.monitorResults).values([result(sourceId, 120, false), result(later, 115, false)]).returning();
  await mockDatabase.insert(schema.monitorResults).values(result(sourceId, 116, true));
  await persistNativeEvidence({ ...scope, userId: null });
  const shown = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 2 });
  expect(shown.map((row) => row.citationQuery).sort()).toEqual(failures.map((row) => `monitor_results.id = ${row.id}`).sort());
});

it("leads with the failure, not a pass, when the alert has the lowest severity", async () => {
  const { scope, sourceId } = await incidentFor("monitor", async (owner) => (await mockDatabase.insert(schema.monitors).values({ ...owner, name: "Checkout", type: "http_request", target: "https://example.com", status: "up" }).returning())[0].id);
  await mockDatabase.update(schema.sreAlertEvents).set({ severity: "sev4" }).where(eq(schema.sreAlertEvents.sourceId, sourceId));
  const result = (at: number, isUp: boolean) => ({ monitorId: sourceId, checkedAt: minutesAgo(at), status: isUp ? ("up" as const) : ("down" as const), isUp });
  const [failing] = await mockDatabase.insert(schema.monitorResults).values(result(121, false)).returning();
  await mockDatabase.insert(schema.monitorResults).values([result(119, true), result(118, true)]);
  await persistNativeEvidence({ ...scope, userId: null });
  // The alert, the monitor and the failure come before both passes.
  const shown = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 3 });
  expect(shown.map((row) => row.citationQuery)).toContain(`monitor_results.id = ${failing.id}`);
});

it("leads with a failed k6 result when the alert has the lowest severity", async () => {
  const { scope, sourceId } = await incidentFor("job", async (owner) => (await mockDatabase.insert(schema.jobs).values({ ...owner, name: "Load", jobType: "k6" }).returning())[0].id);
  await mockDatabase.update(schema.sreAlertEvents).set({ severity: "sev4" }).where(eq(schema.sreAlertEvents.sourceId, sourceId));
  const [run] = await mockDatabase.insert(schema.runs).values({ jobId: sourceId, projectId: scope.projectId, status: "failed", trigger: "schedule", createdAt: minutesAgo(121), completedAt: minutesAgo(121) }).returning();
  const [pass] = await mockDatabase.insert(schema.runs).values({ jobId: sourceId, projectId: scope.projectId, status: "passed", trigger: "schedule", createdAt: minutesAgo(118), completedAt: minutesAgo(118) }).returning();
  const { organizationId, projectId } = scope;
  const [failing] = await mockDatabase.insert(schema.k6PerformanceRuns).values([run, pass].map((r) => ({ organizationId, projectId, jobId: sourceId, runId: r.id, status: r.status, thresholdsPassed: r.status === "passed", startedAt: r.createdAt, completedAt: r.completedAt }))).returning();
  await persistNativeEvidence({ ...scope, userId: null });
  // The alert, the failed run and its k6 result.
  const shown = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 3 });
  expect(shown.map((row) => row.citationQuery)).toContain(`k6_performance_runs.id = ${failing.id}`);
});

describe("the worker's own error, which can name internal infrastructure", () => {
  const before = process.env.SELF_HOSTED;
  afterEach(() => { if (before === undefined) delete process.env.SELF_HOSTED; else process.env.SELF_HOSTED = before; });
  const error = "pods is forbidden on 10.0.0.9";

  it.each([
    ["stays out of the evidence on Cloud", "false", false, false],
    ["is shown on a self-hosted server", "true", false, true],
    ["is the user's own failure when the run has a report", "false", true, true],
  ])("%s", async (_name, selfHosted, hasReport, shown) => {
    process.env.SELF_HOSTED = selfHosted;
    const { scope, sourceId } = await incidentFor("job", async (owner) => (await mockDatabase.insert(schema.jobs).values({ ...owner, name: "Load", jobType: "k6" }).returning())[0].id);
    const ended = { jobId: sourceId, projectId: scope.projectId, status: "error" as const, errorDetails: error, startedAt: minutesAgo(121), completedAt: minutesAgo(120) };
    const [run] = await mockDatabase.insert(schema.runs).values({ ...ended, trigger: "schedule", createdAt: minutesAgo(121) } as never).returning();
    await mockDatabase.insert(schema.k6PerformanceRuns).values({ ...ended, organizationId: scope.organizationId, runId: run.id } as never);
    if (hasReport) await mockDatabase.insert(schema.reports).values({ entityType: "job", entityId: run.id, reportPath: "r", status: "failed", s3Url: "s3://bucket/report/index.html" } as never);

    const { evidence } = (await collectNativeEvidence(scope))!;
    const excerpts = evidence.filter((e) => /^(runs|k6_performance_runs)\.id/.test(e.citationQuery ?? "")).map((e) => e.rawContentExcerpt ?? "");
    expect(excerpts).toHaveLength(2);
    for (const excerpt of excerpts) expect(excerpt.includes(error)).toBe(shown);
  });
});
