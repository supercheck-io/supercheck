/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, inArray } from "drizzle-orm";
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
// Stubs the AI start only: the stub records a real run row, like the runner's insert would.
jest.mock("@/sre/lib/triage-runner", () => ({ startSreIncidentTriage: jest.fn(), completeSreIncidentTriage: jest.fn(async () => undefined) }));
// The queue is replaced by a recorder; tests hand recorded jobs to the real processor.
jest.mock("@/sre/lib/background-alert-triage-queue", () => ({
  enqueueSreAlertTriageJob: jest.fn(async (job: unknown) => ({ data: job })),
  enqueueSreSourceFailure: jest.fn(async (failure: unknown) => ({ data: { sourceFailure: failure } })),
  enqueueSreSourceRecovery: jest.fn(async (recovery: unknown) => ({ data: { sourceRecovery: recovery } })),
}));

import { announceMissedIncidents, openUnsignalledFailures, reconcileRecoveries, retriageStaleRuns, sweepSreIncidents } from "./incident-sweep";
import { processSreBackgroundAlertTriageJob } from "./background-alert-triage";
import { enqueueSreAlertTriageJob, enqueueSreSourceFailure } from "@/sre/lib/background-alert-triage-queue";
import { failStaleSreRuns } from "./stale-run-recovery";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { startSreIncidentTriage } from "@/sre/lib/triage-runner";
import * as triageQueue from "@/sre/lib/background-alert-triage-queue";
import { relayControlPlaneSignals } from "./control-plane-signal-relay";
import { sreDailyTokenLimitResponse } from "@/lib/sre/sre-daily-token-limit";
import { validateAIConfiguration } from "@/lib/ai/ai-provider";
import { WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";
import { editIncident } from "@/lib/sre/incident-edit";

const execFileAsync = promisify(execFile);
const dbName = `incident_sweep_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const captured: { query: string; params: unknown[] }[] = [];
const startMock = startSreIncidentTriage as jest.Mock;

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
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (query, params) => void captured.push({ query, params }) } });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
let counter = 0;

type Tenant = { orgId: string; projectId: string; monitorId: string; jobId: string };

async function tenant(): Promise<Tenant> {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: org.id, projectId: project.id, name: "API", type: "http_request", target: "https://example.com", status: "down" })
    .returning();
  const [job] = await mockDatabase
    .insert(schema.jobs)
    .values({ organizationId: org.id, projectId: project.id, name: "Nightly", cronSchedule: null, status: "failed" } as never)
    .returning();
  return { orgId: org.id, projectId: project.id, monitorId: monitor.id, jobId: job.id };
}

async function setMonitor(t: Tenant, status: "up" | "down", changedMinutesAgo: number, alertConfig?: Record<string, unknown>) {
  await mockDatabase
    .update(schema.monitors)
    .set({ status, lastStatusChangeAt: minutesAgo(changedMinutesAgo), ...(alertConfig ? { alertConfig: alertConfig as never } : {}) })
    .where(eq(schema.monitors.id, t.monitorId));
}

async function jobRun(t: Tenant, status: "passed" | "failed" | "blocked", completedMinutesAgo: number) {
  await mockDatabase.insert(schema.runs).values({ jobId: t.jobId, projectId: t.projectId, status, completedAt: minutesAgo(completedMinutesAgo) });
}

/** An incident opened by an alert (trigger alert event linked), last alerted `alertMinutesAgo` ago. */
async function incident(
  t: Tenant,
  opts: { source?: "monitor" | "job"; sourceId?: string; alertMinutesAgo?: number; createdMinutesAgo?: number; manual?: boolean; acked?: boolean; status?: "triggered" | "resolved"; withAlert?: boolean; type?: string; role?: "trigger" | "related" } = {},
) {
  const source = opts.source ?? "monitor";
  const sourceId = opts.sourceId ?? (source === "monitor" ? t.monitorId : t.jobId);
  const alertAt = minutesAgo(opts.alertMinutesAgo ?? 60);
  const [user] = opts.manual ? await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.com` }).returning() : [];
  const [row] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({
      organizationId: t.orgId,
      projectId: t.projectId,
      incidentNumber: ++counter,
      title: "API: Monitor down",
      severity: "sev2",
      status: opts.status ?? "triggered",
      alertCount: 1,
      lastAlertAt: alertAt,
      acknowledgedAt: opts.acked ? new Date() : null,
      createdByUserId: user?.id ?? null,
      createdAt: minutesAgo(opts.createdMinutesAgo ?? 60),
      updatedAt: new Date(),
    })
    .returning();
  if (opts.withAlert === false) return row.id;
  const type = opts.type ?? (source === "monitor" ? "monitor_failure" : "job_failed");
  const dedupKey = [t.projectId, source, sourceId, type].join(":");
  const [event] = await mockDatabase
    .insert(schema.sreAlertEvents)
    .values({
      organizationId: t.orgId,
      projectId: t.projectId,
      fingerprintHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      dedupKey,
      severity: "sev2",
      status: "firing",
      sourceType: source,
      sourceId,
      title: `API: ${source === "monitor" ? "Monitor down" : "Job failed"}`,
      firedAt: alertAt,
    })
    .returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: row.id, alertEventId: event.id, role: opts.role ?? "trigger", alertFiredAt: alertAt });
  return row.id;
}

async function statusOf(...ids: string[]) {
  const rows = await mockDatabase.select({ id: schema.sreIncidents.id, status: schema.sreIncidents.status }).from(schema.sreIncidents).where(inArray(schema.sreIncidents.id, ids));
  return Object.fromEntries(rows.map((r) => [r.id, r.status]));
}

async function run(
  t: Tenant,
  incidentId: string,
  opts: { origin?: "auto" | "manual"; status: "failed" | "running" | "completed"; startedMinutesAgo?: number; errorCode?: string },
) {
  await mockDatabase.insert(schema.sreInvestigationRuns).values({
    organizationId: t.orgId,
    projectId: t.projectId,
    incidentId,
    agentType: "triage",
    status: opts.status,
    modelId: "m",
    origin: opts.origin ?? "auto",
    startedAt: minutesAgo(opts.startedMinutesAgo ?? 60),
    agentStateSnapshot: opts.errorCode ? { errorCode: opts.errorCode } : null,
  });
}

const staleAuto = (t: Tenant, id: string) => run(t, id, { status: "failed", errorCode: "stale_run" });

async function runRows(incidentId: string) {
  return mockDatabase.select().from(schema.sreInvestigationRuns).where(eq(schema.sreInvestigationRuns.incidentId, incidentId));
}

beforeEach(async () => {
  jest.clearAllMocks();
  process.env.SRE_AUTOMATION_ENABLED = "true";
  delete process.env.SRE_ENABLED;
  await client`TRUNCATE organization, "user" CASCADE`;
  (validateAIConfiguration as jest.Mock).mockReset();
  startMock.mockImplementation(async (input: { organizationId: string; projectId: string; incidentId: string }) => {
    const [row] = await mockDatabase
      .insert(schema.sreInvestigationRuns)
      .values({ organizationId: input.organizationId, projectId: input.projectId, incidentId: input.incidentId, agentType: "triage", status: "running", modelId: "m", origin: "auto" })
      .returning();
    return { success: true, investigationRunId: row.id, run: row, incident: {}, startedAt: Date.now() };
  });
});

describe("recovery reconcile", () => {
  it("resolves an open automatic incident whose monitor went up after its last alert", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const id = await incident(t, { alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
    const [row] = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.id, id));
    expect(row.resolutionSummary).toContain("Recovered automatically");
    // A second sweep finds nothing left to do.
    expect(await reconcileRecoveries()).toBe(0);
  });

  it("announces a recent recovery but resolves nothing whose last alert is older than the window", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const recent = await incident(t, { alertMinutesAgo: 30 });
    const old = await tenant();
    await setMonitor(old, "up", 10);
    const oldId = await incident(old, { alertMinutesAgo: 3 * 24 * 60 });
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(recent, oldId)).toEqual({ [recent]: "resolved", [oldId]: "triggered" });
    const announced = (notifyIncidentEvent as jest.Mock).mock.calls.map(([arg]) => arg.incidentId);
    expect(announced).toEqual([recent]);
  });

  it("does not hold a batch slot for a source whose newer open incident alerted after the recovery", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 20);
    await incident(t, { alertMinutesAgo: 40 });
    await incident(t, { alertMinutesAgo: 5 });
    expect(await reconcileRecoveries()).toBe(0);
    expect(captured.some(({ query }) => /having/i.test(query))).toBe(true);
  });

  it("leaves a monitor that is still down, or failed again after it came up, alone", async () => {
    const down = await tenant();
    await setMonitor(down, "down", 10);
    const downId = await incident(down, { alertMinutesAgo: 30 });
    // Up, but the incident's latest alert is newer than the recovery.
    const newer = await tenant();
    await setMonitor(newer, "up", 30);
    const newerId = await incident(newer, { alertMinutesAgo: 5 });
    expect(await reconcileRecoveries()).toBe(0);
    expect(await statusOf(downId, newerId)).toEqual({ [downId]: "triggered", [newerId]: "triggered" });
  });

  it("does not resolve over a newer failure alert recorded in alert history", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const id = await incident(t, { alertMinutesAgo: 30 });
    await mockDatabase.insert(schema.alertHistory).values({ projectId: t.projectId, message: "down", type: "monitor_failure", target: "API", targetType: "monitor", monitorId: t.monitorId, provider: "slack", status: "sent", sentAt: minutesAgo(1) });
    await reconcileRecoveries();
    expect((await statusOf(id))[id]).toBe("triggered");
  });

  it("resolves an incident a person opened from an alert once its check is up again", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const id = await incident(t, { manual: true, alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
  });

  it("leaves an incident a person opened from an alert that had already recovered", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const id = await incident(t, { manual: true, alertMinutesAgo: 30, createdMinutesAgo: 1 });
    expect(await reconcileRecoveries()).toBe(0);
    expect((await statusOf(id))[id]).toBe("triggered");
    // The alert ends all the same, so its service no longer counts it as firing.
    const events = await mockDatabase.select({ status: schema.sreAlertEvents.status }).from(schema.sreAlertEvents).where(eq(schema.sreAlertEvents.projectId, t.projectId));
    expect(events).toEqual([{ status: "resolved" }]);
  });

  it("never touches declared, acknowledged or source-less incidents", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const manual = await incident(t, { manual: true, role: "related", alertMinutesAgo: 30 });
    const acked = await incident(t, { acked: true, alertMinutesAgo: 30 });
    const noSource = await incident(t, { withAlert: false, alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(0);
    expect(await statusOf(manual, acked, noSource)).toEqual({ [manual]: "triggered", [acked]: "triggered", [noSource]: "triggered" });
  });

  it.each(["single", "regional", "closed cycle"])("dates recovery to the third pass when opened mid-streak (%s)", async (mode) => {
    const t = await tenant();
    const multi = mode !== "single";
    const times = [10, 7, 5, 1].map(minutesAgo);
    await setMonitor(t, "up", 11, { recoveryThreshold: 3 });
    const id = await incident(t, { manual: true, alertMinutesAgo: 30, createdMinutesAgo: 8 });
    if (multi) {
      await mockDatabase.update(schema.monitors).set({
        config: { aggregatedAlertState: { consecutiveSuccessCount: 4 } } as never,
      }).where(eq(schema.monitors.id, t.monitorId));
    }
    for (const [index, checkedAt] of times.entries()) {
      const group = randomUUID();
      const locations = multi ? ["us-east", "eu-central"] as const : ["us-east"] as const;
      if (mode === "closed cycle") {
        await mockDatabase.insert(schema.monitorCycles).values({
          id: group, monitorId: t.monitorId, scheduledFor: checkedAt, deadlineAt: checkedAt,
          expectedLocations: [...locations], strategy: "any", threshold: 1, status: "closed",
          evaluation: {
            previousStatus: index ? "up" : "down", currentStatus: "up", reason: "up", avgResponseTimeMs: 1,
            observedAt: checkedAt.toISOString(),
            alertState: { consecutiveSuccessCount: index + 1, consecutiveFailureCount: 0, alertsSentForFailure: 0, alertsSentForRecovery: 0 },
          },
        });
      }
      await mockDatabase.insert(schema.monitorResults).values(locations.map((location) => ({
        monitorId: t.monitorId, location, executionGroupId: group,
        // A late region must not move the time at which the cycle was judged.
        checkedAt: mode === "closed cycle" && location === "eu-central" ? new Date(checkedAt.getTime() + 5000) : checkedAt,
        status: "up" as const, isUp: true, consecutiveSuccessCount: index + 1,
      })));
    }
    expect(await reconcileRecoveries()).toBe(1);
    const [row] = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.id, id));
    expect(row.status).toBe("resolved");
    expect(row.resolvedAt).toEqual(times[2]);
  });

  it("respects autoResolveIncident=false and a recovery threshold above 1 (resolves only once the streak is met)", async () => {
    const off = await tenant();
    await setMonitor(off, "up", 10, { autoResolveIncident: false });
    const offId = await incident(off, { alertMinutesAgo: 30 });
    const streak = await tenant();
    await setMonitor(streak, "up", 10, { recoveryThreshold: 3 });
    const streakId = await incident(streak, { alertMinutesAgo: 30 });
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: streak.monitorId, checkedAt: minutesAgo(5), status: "up", isUp: true, consecutiveSuccessCount: 2 });
    // The worker's one recovery signal was lost; the monitor has since passed 3 checks in a row.
    const met = await tenant();
    await setMonitor(met, "up", 10, { recoveryThreshold: 3 });
    const metId = await incident(met, { alertMinutesAgo: 30 });
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: met.monitorId, checkedAt: minutesAgo(5), status: "up", isUp: true, consecutiveSuccessCount: 3 });
    const one = await tenant();
    await setMonitor(one, "up", 10, { recoveryThreshold: 1, autoResolveIncident: true });
    const oneId = await incident(one, { alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(2);
    expect(await statusOf(offId, streakId, metId, oneId)).toEqual({ [offId]: "triggered", [streakId]: "triggered", [metId]: "resolved", [oneId]: "resolved" });
  });

  it("does not read the pass count of a late check that a newer one had already replaced", async () => {
    // Three real passes, then the leftover of an older failing check; and the reverse.
    const met = await tenant();
    await setMonitor(met, "up", 10, { recoveryThreshold: 3 });
    const metId = await incident(met, { alertMinutesAgo: 30 });
    const early = await tenant();
    await setMonitor(early, "up", 10, { recoveryThreshold: 3 });
    const earlyId = await incident(early, { alertMinutesAgo: 30 });
    const superseded = { superseded: true } as never;
    await mockDatabase.insert(schema.monitorResults).values([
      { monitorId: met.monitorId, checkedAt: minutesAgo(5), status: "up", isUp: true, consecutiveSuccessCount: 3 },
      { monitorId: met.monitorId, checkedAt: minutesAgo(4), status: "down", isUp: false, consecutiveFailureCount: 1, details: superseded },
      { monitorId: early.monitorId, checkedAt: minutesAgo(5), status: "up", isUp: true, consecutiveSuccessCount: 1 },
      { monitorId: early.monitorId, checkedAt: minutesAgo(4), status: "up", isUp: true, consecutiveSuccessCount: 3, details: superseded },
    ]);
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(metId, earlyId)).toEqual({ [metId]: "resolved", [earlyId]: "triggered" });
  });

  it("finds a joined check whose recovery signal was lost after the check that opened the incident recovered", async () => {
    const t = await tenant();
    // Auto-resolve is off on the joined check only: the check that opened the incident decides.
    const id = await incident(t, { alertMinutesAgo: 10 });
    await setMonitor(t, "up", 20);
    await mockDatabase.update(schema.sreAlertEvents).set({ status: "resolved", resolvedAt: minutesAgo(20) }).where(eq(schema.sreAlertEvents.sourceId, t.monitorId));
    const [joined] = await mockDatabase
      .insert(schema.monitors)
      .values({ organizationId: t.orgId, projectId: t.projectId, name: "API EU", type: "http_request", target: "https://example.com", status: "down", lastStatusChangeAt: minutesAgo(30), alertConfig: { enabled: true, autoResolveIncident: false } } as never)
      .returning();
    const [event] = await mockDatabase
      .insert(schema.sreAlertEvents)
      .values({ organizationId: t.orgId, projectId: t.projectId, fingerprintHash: "e".repeat(64), dedupKey: [t.projectId, "monitor", joined.id, "monitor_failure"].join(":"), severity: "sev2", status: "firing", sourceType: "monitor", sourceId: joined.id, title: "API EU: Monitor down", firedAt: minutesAgo(10) } as never)
      .returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: id, alertEventId: event.id, role: "related" });
    expect(await reconcileRecoveries()).toBe(0);
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: minutesAgo(5) }).where(eq(schema.monitors.id, joined.id));
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
  });

  it("job source: resolves when the latest run passed, not when it failed", async () => {
    const ok = await tenant();
    await jobRun(ok, "failed", 40);
    await jobRun(ok, "passed", 10);
    const okId = await incident(ok, { source: "job", alertMinutesAgo: 30 });
    const bad = await tenant();
    await jobRun(bad, "passed", 20);
    await jobRun(bad, "failed", 10);
    const badId = await incident(bad, { source: "job", alertMinutesAgo: 30 });
    const old = await tenant();
    await jobRun(old, "passed", 50); // passed before the last alert
    const oldId = await incident(old, { source: "job", alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(okId, badId, oldId)).toEqual({ [okId]: "resolved", [badId]: "triggered", [oldId]: "triggered" });
  });

  it("job source: a run that started before the failure and passed after it is no recovery", async () => {
    const t = await tenant();
    const add = (status: "passed" | "failed", created: number, completed: number) =>
      mockDatabase.insert(schema.runs).values({ jobId: t.jobId, projectId: t.projectId, status, createdAt: minutesAgo(created), completedAt: minutesAgo(completed) });
    await add("passed", 30, 10);
    await add("failed", 20, 15);
    const id = await incident(t, { source: "job", alertMinutesAgo: 15 });
    expect(await reconcileRecoveries()).toBe(0);
    await add("passed", 8, 5);
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(id)).toEqual({ [id]: "resolved" });
  });

  it("job source: resolves although the runs after the pass were blocked", async () => {
    const t = await tenant();
    await jobRun(t, "passed", 20);
    await jobRun(t, "blocked", 10);
    const id = await incident(t, { source: "job", alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(id)).toEqual({ [id]: "resolved" });
  });

  it("job source: resolves although a worker restart cut off the run after the pass", async () => {
    const t = await tenant();
    await jobRun(t, "passed", 20);
    await mockDatabase.insert(schema.runs).values({ jobId: t.jobId, projectId: t.projectId, status: "failed", errorDetails: WORKER_INTERRUPTED_ERROR, completedAt: minutesAgo(10) });
    const id = await incident(t, { source: "job", alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(id)).toEqual({ [id]: "resolved" });
  });

  it("isolates tenants: only the organization whose source recovered changes", async () => {
    const a = await tenant();
    const b = await tenant();
    await setMonitor(a, "up", 10);
    await setMonitor(b, "down", 10);
    const aId = await incident(a);
    const bId = await incident(b);
    // B's incident points at A's (recovered) monitor: a different organization must not be resolved through it.
    const crossId = await incident(b, { sourceId: a.monitorId });
    expect(await reconcileRecoveries()).toBe(1);
    expect(await statusOf(aId, bId, crossId)).toEqual({ [aId]: "resolved", [bId]: "triggered", [crossId]: "triggered" });
  });
});

describe("an incident whose first message was never sent", () => {
  const announced = () => (notifyIncidentEvent as jest.Mock).mock.calls.map(([event]) => event).filter(({ event }) => event === "created");

  /** With `stop`, the process stops right after the incident is stored: up to the commit all is real, nothing after it runs. */
  async function open(t: Tenant, { stop, stored }: { stop: boolean; stored?: () => Promise<unknown> }) {
    const [alert] = await mockDatabase
      .insert(schema.alertHistory)
      .values({ projectId: t.projectId, message: "down", type: "monitor_failure", target: "API", targetType: "monitor", monitorId: t.monitorId, provider: "slack", status: "failed", sentAt: new Date(), deliveryMetadata: { provider: { preset: "pagerduty" } } as never })
      .returning();
    const transaction = mockDatabase.transaction.bind(mockDatabase);
    const spy = jest.spyOn(mockDatabase, "transaction").mockImplementation((async (work: never) => {
      const result = await transaction(work);
      if (result && typeof result === "object" && "createdAssigneeUserId" in result) {
        await stored?.();
        if (stop) throw new Error("process stopped");
      }
      return result;
    }) as never);
    const job = processSreBackgroundAlertTriageJob({ alertHistoryId: alert.id });
    if (stop) await expect(job).rejects.toThrow("process stopped");
    else await job;
    spy.mockRestore();
    const [row] = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.organizationId, t.orgId));
    return { id: row.id, alertId: alert.id };
  }
  const openAndStop = (t: Tenant) => open(t, { stop: true });
  const age = (id: string, minutes: number) =>
    mockDatabase.update(schema.sreIncidents).set({ createdAt: minutesAgo(minutes) }).where(eq(schema.sreIncidents.id, id));

  it("sends it once, also when two sweeps run at the same time", async () => {
    const t = await tenant();
    const { id, alertId } = await openAndStop(t);
    expect(announced()).toHaveLength(0);
    await age(id, 3);
    expect((await Promise.all([announceMissedIncidents(), announceMissedIncidents()])).reduce((sum, count) => sum + count)).toBe(1);
    expect(announced()).toEqual([expect.objectContaining({ organizationId: t.orgId, projectId: t.projectId, incidentId: id, triggerAlertHistoryId: alertId })]);
    expect(await sweepSreIncidents()).toMatchObject({ announced: 0 });
    expect(announced()).toHaveLength(1);
    // The failed delivery is on the timeline too, as it would have been without the stop.
    const events = await mockDatabase.select().from(schema.sreIncidentTimelineEvents).where(eq(schema.sreIncidentTimelineEvents.incidentId, id));
    expect(events.filter((event) => event.eventType === "notification")).toHaveLength(1);
  });

  it("leaves an incident alone whose message was sent, is just being sent, is too old, or no longer needs one", async () => {
    await age((await open(await tenant(), { stop: false })).id, 3);
    expect(announced()).toHaveLength(1);
    await openAndStop(await tenant());
    await age((await openAndStop(await tenant())).id, 3 * 60);
    const acknowledged = await openAndStop(await tenant());
    await age(acknowledged.id, 3);
    await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: new Date() }).where(eq(schema.sreIncidents.id, acknowledged.id));
    const resolved = await openAndStop(await tenant());
    await age(resolved.id, 3);
    await mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.sreIncidents.id, resolved.id));
    const reopened = await openAndStop(await tenant());
    await age(reopened.id, 3);
    await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: new Date() }).where(eq(schema.sreIncidents.id, reopened.id));
    const deletedProject = await tenant();
    await age((await openAndStop(deletedProject)).id, 3);
    await mockDatabase.update(schema.projects).set({ status: "deleted" }).where(eq(schema.projects.id, deletedProject.projectId));
    expect(await announceMissedIncidents()).toBe(0);
    expect(announced()).toHaveLength(1);
  });

  it("skips an incident that someone acknowledges, or whose project is deleted, while the sweep sends another one", async () => {
    const first = await openAndStop(await tenant());
    const second = await openAndStop(await tenant());
    const gone = await tenant();
    await age(first.id, 4);
    await age(second.id, 3);
    await age((await openAndStop(gone)).id, 3);
    (notifyIncidentEvent as jest.Mock).mockImplementationOnce(async () => {
      await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: new Date() }).where(eq(schema.sreIncidents.id, second.id));
      await mockDatabase.update(schema.projects).set({ status: "deleted" }).where(eq(schema.projects.id, gone.projectId));
    });
    expect(await announceMissedIncidents()).toBe(1);
    expect(announced().map(({ incidentId }) => incidentId)).toEqual([first.id]);
  });

  it("still records the failed page when someone acknowledges before the first message", async () => {
    const t = await tenant();
    const { id } = await open(t, {
      stop: false,
      stored: () => mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: new Date() }).where(eq(schema.sreIncidents.projectId, t.projectId)),
    });
    expect(announced()).toHaveLength(0);
    const events = await mockDatabase.select().from(schema.sreIncidentTimelineEvents).where(eq(schema.sreIncidentTimelineEvents.incidentId, id));
    expect(events.filter((event) => event.eventType === "notification").map((event) => event.eventData)).toEqual([expect.objectContaining({ kind: "page_failed", fallback: "none" })]);
  });

  it("names where the late message went, also when the alert job was retried before it", async () => {
    const { id, alertId } = await openAndStop(await tenant());
    await processSreBackgroundAlertTriageJob({ alertHistoryId: alertId });
    await age(id, 3);
    (notifyIncidentEvent as jest.Mock).mockImplementationOnce(async ({ report }) => {
      report.fallback = "policy_channels";
    });
    expect(await announceMissedIncidents()).toBe(1);
    const events = await mockDatabase.select().from(schema.sreIncidentTimelineEvents).where(eq(schema.sreIncidentTimelineEvents.incidentId, id));
    expect(events.filter((event) => event.eventType === "notification").map((event) => event.eventData)).toEqual([expect.objectContaining({ kind: "page_failed", fallback: "policy_channels" })]);
  });
});

describe("unsignalled monitor failures", () => {
  const enqueueMock = enqueueSreSourceFailure as jest.Mock;
  const incidentOnly = { enabled: false, incidentEnabled: true, failureThreshold: 1, incidentSeverity: "sev2", autoResolveIncident: true, notificationProviders: [] };

  /** A monitor down since `downMinutesAgo` whose latest check counted `alertsSent` alert windows. */
  async function failing(
    t: Tenant,
    opts: { alertConfig?: Record<string, unknown>; alertsSent?: number; failures?: number; downMinutesAgo?: number; checkedAt?: Date; config?: Record<string, unknown> } = {},
  ) {
    const checkedAt = opts.checkedAt ?? minutesAgo(1);
    await mockDatabase
      .update(schema.monitors)
      .set({
        status: "down",
        lastStatusChangeAt: opts.downMinutesAgo === 0 ? checkedAt : minutesAgo(opts.downMinutesAgo ?? 4),
        lastCheckAt: checkedAt,
        alertConfig: (opts.alertConfig ?? incidentOnly) as never,
        ...(opts.config ? { config: opts.config as never } : {}),
      })
      .where(eq(schema.monitors.id, t.monitorId));
    await mockDatabase.insert(schema.monitorResults).values({
      monitorId: t.monitorId,
      checkedAt,
      status: "down",
      isUp: false,
      consecutiveFailureCount: opts.failures ?? 4,
      alertsSentForFailure: opts.alertsSent ?? 1,
    });
    return checkedAt;
  }

  /** Runs the sweep, then hands every queued job to the real processor, as the app's consumer would. */
  async function sweepAndProcess() {
    enqueueMock.mockClear();
    const queued = await openUnsignalledFailures();
    for (const [failure] of enqueueMock.mock.calls) await processSreBackgroundAlertTriageJob({ sourceFailure: failure });
    return queued;
  }

  async function monitorIncidents(t: Tenant) {
    return mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.organizationId, t.orgId));
  }

  it("opens one incident for an incident-only monitor with no channels (the QA scenario), and only once", async () => {
    const t = await tenant();
    const checkedAt = await failing(t);
    expect(await sweepAndProcess()).toBe(1);
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ sourceId: t.monitorId, type: "monitor_failure", firedAt: checkedAt.toISOString() }), checkedAt);
    const [opened] = await monitorIncidents(t);
    expect(opened).toMatchObject({ title: "API: Monitor down", severity: "sev2", status: "triggered", alertCount: 1 });
    // Later ticks see it covered, so one outage never opens a second incident.
    expect(await sweepAndProcess()).toBe(0);
    expect(await monitorIncidents(t)).toHaveLength(1);
  });

  it("opens the incident for a monitor that alerts to channels, with incidents on by default", async () => {
    const t = await tenant();
    await failing(t, { alertConfig: { enabled: true, alertOnFailure: true, failureThreshold: 3, notificationProviders: [randomUUID()] }, failures: 3 });
    expect(await sweepAndProcess()).toBe(1);
    expect(await monitorIncidents(t)).toHaveLength(1);
  });

  it("opens the incident although a late check that a newer one had already replaced is the latest row", async () => {
    const t = await tenant();
    await failing(t, { failures: 3 });
    await mockDatabase.insert(schema.monitorResults).values({
      monitorId: t.monitorId, checkedAt: new Date(Date.now() - 45_000), status: "up", isUp: true, consecutiveSuccessCount: 1, details: { superseded: true } as never,
    });
    expect(await sweepAndProcess()).toBe(1);
    expect(await monitorIncidents(t)).toHaveLength(1);
  });

  it("opens the incident of a long outage whose checks always land just before the tick (alerts on, no channel)", async () => {
    const t = await tenant();
    const alertsNoChannel = { enabled: true, alertOnFailure: true, incidentEnabled: true, failureThreshold: 3, recoveryThreshold: 1, notificationProviders: [] };
    // The third check counted the alert minutes ago; every check since lands 9 s before the sweep runs.
    await mockDatabase.insert(schema.monitorResults).values({
      monitorId: t.monitorId, checkedAt: minutesAgo(3), status: "down", isUp: false, consecutiveFailureCount: 3, alertsSentForFailure: 1,
    });
    await failing(t, { alertConfig: alertsNoChannel, failures: 7, checkedAt: new Date(Date.now() - 9_000) });
    expect(await sweepAndProcess()).toBe(1);
    expect(await monitorIncidents(t)).toHaveLength(1);
  });

  it("keeps the grace when the only earlier alerted check is from a previous outage or itself inside the grace", async () => {
    // Flapped: alerted three minutes ago in the last outage, down again since this check.
    const flapped = await tenant();
    await mockDatabase.insert(schema.monitorResults).values({
      monitorId: flapped.monitorId, checkedAt: minutesAgo(3), status: "down", isUp: false, consecutiveFailureCount: 3, alertsSentForFailure: 1,
    });
    await failing(flapped, { failures: 1, downMinutesAgo: 0, checkedAt: new Date(Date.now() - 9_000) });

    const fresh = await tenant();
    await mockDatabase.insert(schema.monitorResults).values({
      monitorId: fresh.monitorId, checkedAt: new Date(Date.now() - 20_000), status: "down", isUp: false, consecutiveFailureCount: 3, alertsSentForFailure: 1,
    });
    await failing(fresh, { failures: 4, checkedAt: new Date(Date.now() - 9_000) });

    expect(await sweepAndProcess()).toBe(0);
  });

  it("signals a multi-location monitor whose cycles close just before the tick (an older control plane never signals)", async () => {
    const t = await tenant();
    const locationConfig = { enabled: true, locations: ["eu-central", "us-east"] };
    await failing(t, {
      alertsSent: 0,
      checkedAt: new Date(Date.now() - 9_000),
      config: { locationConfig, aggregatedAlertState: { alertsSentForFailure: 1, consecutiveFailureCount: 5 } },
    });
    expect(await sweepAndProcess()).toBe(1);
    expect(await monitorIncidents(t)).toHaveLength(1);
  });

  it("waits for the worker to count the alert: below the failure threshold nothing opens", async () => {
    const t = await tenant();
    await failing(t, { alertConfig: { ...incidentOnly, failureThreshold: 3 }, failures: 2, alertsSent: 0 });
    expect(await sweepAndProcess()).toBe(0);
    expect(await monitorIncidents(t)).toHaveLength(0);
  });

  it("skips monitors with incidents off, alerts off without the opt-in, or paused", async () => {
    const off = await tenant();
    await failing(off, { alertConfig: { enabled: true, incidentEnabled: false } });
    const silent = await tenant();
    await failing(silent, { alertConfig: { enabled: false } });
    const paused = await tenant();
    await failing(paused);
    await mockDatabase.update(schema.monitors).set({ status: "paused" }).where(eq(schema.monitors.id, paused.monitorId));
    expect(await sweepAndProcess()).toBe(0);
  });

  it("stays quiet while the monitor is in maintenance", async () => {
    const t = await tenant();
    await failing(t);
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (uuidv7(), ${t.orgId}, ${t.projectId}, 'Deploy', 'project', 'once', 'UTC', '00:00', 60, '2026-01-01', ${minutesAgo(10).toISOString()}::timestamptz, now() + interval '10 minutes')`;
    expect(await sweepAndProcess()).toBe(0);
    expect(await monitorIncidents(t)).toHaveLength(0);
  });

  it("opens nothing for an organization that is pending deletion", async () => {
    const t = await tenant();
    await failing(t);
    await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${t.orgId}`;
    expect(await sweepAndProcess()).toBe(0);
    await client`UPDATE organization SET deletion_requested_at = NULL WHERE id = ${t.orgId}`;
    expect(await sweepAndProcess()).toBe(1);
  });

  describe("with an alert whose incident job was lost", () => {
    const missedMock = enqueueSreAlertTriageJob as jest.Mock;
    // Counting only: the stubbed AI run never finishes, so a second job on the incident could not start one.
    beforeEach(() => void delete process.env.SRE_AUTOMATION_ENABLED);

    /** One sweep tick, then every queued job in the given order. */
    async function tick(order: "alerts first" | "signal first") {
      missedMock.mockClear();
      enqueueMock.mockClear();
      const result = await sweepSreIncidents();
      const alerts = missedMock.mock.calls.map(([job]) => job);
      const signals = enqueueMock.mock.calls.map(([sourceFailure]) => ({ sourceFailure }));
      for (const job of order === "alerts first" ? [...alerts, ...signals] : [...signals, ...alerts]) await processSreBackgroundAlertTriageJob(job);
      return result;
    }

    async function sentAlert(t: Tenant, sentMinutesAgo: number) {
      await mockDatabase.insert(schema.alertHistory).values({ projectId: t.projectId, message: "down", type: "monitor_failure", target: "API", targetType: "monitor", monitorId: t.monitorId, provider: "slack", status: "sent", sentAt: minutesAgo(sentMinutesAgo), observedAt: minutesAgo(sentMinutesAgo) });
    }

    it.each(["alerts first", "signal first"] as const)("counts each alert once when the same tick also signals the outage (%s)", async (order) => {
      const t = await tenant();
      const checkedAt = await failing(t, { downMinutesAgo: 10, alertConfig: { enabled: true, notificationProviders: ["p"] } });
      await sentAlert(t, 8);
      await sentAlert(t, 5);
      expect(await tick(order)).toMatchObject({ requeued: 2, signalled: 1 });
      // The job is still keyed by the latest check, so a later check can retry it.
      expect(enqueueMock).toHaveBeenCalledWith(expect.anything(), checkedAt);
      const [opened] = await monitorIncidents(t);
      expect(opened.alertCount).toBe(2);
      expect(await tick(order)).toMatchObject({ requeued: 0, signalled: 0 });
    });

    it("signals the latest check when the requeued alert is from an earlier outage", async () => {
      const t = await tenant();
      const checkedAt = await failing(t, { downMinutesAgo: 4, alertConfig: { enabled: true, notificationProviders: ["p"] } });
      await sentAlert(t, 20);
      expect(await sweepSreIncidents()).toMatchObject({ requeued: 1, signalled: 1 });
      expect(enqueueMock).toHaveBeenLastCalledWith(expect.objectContaining({ firedAt: checkedAt.toISOString() }), checkedAt);
    });
  });

  it("reads a multi-location monitor's counters from its aggregated state, not a result row", async () => {
    const t = await tenant();
    const locationConfig = { enabled: true, locations: ["eu-central", "us-east"] };
    await failing(t, { alertsSent: 0, config: { locationConfig, aggregatedAlertState: { alertsSentForFailure: 1, consecutiveFailureCount: 3 } } });
    expect(await sweepAndProcess()).toBe(1);
    expect(await monitorIncidents(t)).toHaveLength(1);

    const notYet = await tenant();
    await failing(notYet, { alertsSent: 1, config: { locationConfig, aggregatedAlertState: { alertsSentForFailure: 0, consecutiveFailureCount: 1 } } });
    expect(await sweepAndProcess()).toBe(0);
  });

  it("reads the aggregated state when default regions ran the cycle, without a location config", async () => {
    const t = await tenant();
    const checkedAt = await failing(t, { alertsSent: 0, config: { aggregatedAlertState: { alertsSentForFailure: 1, consecutiveFailureCount: 2 } } });
    // The same cycle also reported from a second region: the worker evaluated it as multi-location.
    const [latest] = await mockDatabase.select().from(schema.monitorResults).where(eq(schema.monitorResults.monitorId, t.monitorId));
    await mockDatabase.update(schema.monitorResults).set({ executionGroupId: "cycle-1", location: "eu-central" }).where(eq(schema.monitorResults.id, latest.id));
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: t.monitorId, checkedAt: new Date(checkedAt.getTime() - 1000), status: "down", isUp: false, location: "us-east", executionGroupId: "cycle-1" });
    expect(await sweepAndProcess()).toBe(1);
    expect(await monitorIncidents(t)).toHaveLength(1);
  });

  it("leaves a check from the last 30 seconds to the worker's own signal", async () => {
    const t = await tenant();
    // The latest check is the one that counted the alert.
    await failing(t, { checkedAt: new Date() });
    expect(await sweepAndProcess()).toBe(0);
  });

  it("does not count an incident of an earlier outage, nor reopen one a person resolved during this outage", async () => {
    const earlier = await tenant();
    await incident(earlier, { alertMinutesAgo: 60, status: "resolved" });
    await failing(earlier, { downMinutesAgo: 10 });
    expect(await sweepAndProcess()).toBe(1);

    const closedByPerson = await tenant();
    await failing(closedByPerson, { downMinutesAgo: 30 });
    await incident(closedByPerson, { alertMinutesAgo: 20, status: "resolved" });
    expect(await sweepAndProcess()).toBe(0);
  });

  it("refreshes the open incident of an outage older than the recovery window once a day, so recovery still resolves it", async () => {
    const t = await tenant();
    await failing(t, { downMinutesAgo: 3 * 24 * 60 });
    const id = await incident(t, { alertMinutesAgo: 3 * 24 * 60 - 5, createdMinutesAgo: 3 * 24 * 60 - 5 });
    expect(await sweepAndProcess()).toBe(1);
    const [refreshed] = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.id, id));
    expect(refreshed.alertCount).toBe(2);
    expect(refreshed.lastAlertAt!.getTime()).toBeGreaterThan(minutesAgo(5).getTime());
    // Refreshed today: nothing more until tomorrow.
    expect(await sweepAndProcess()).toBe(0);
    await setMonitor(t, "up", 0.5);
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: t.monitorId, status: "up", isUp: true, consecutiveSuccessCount: 1 });
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
  });

  it("still refreshes an open incident when an earlier incident of the same outage was resolved by a person", async () => {
    const t = await tenant();
    await failing(t, { downMinutesAgo: 3 * 24 * 60 });
    await incident(t, { alertMinutesAgo: 3 * 24 * 60 - 5, createdMinutesAgo: 3 * 24 * 60 - 5, status: "resolved" });
    const open = await incident(t, { alertMinutesAgo: 2 * 24 * 60, createdMinutesAgo: 2 * 24 * 60 });
    expect(await sweepAndProcess()).toBe(1);
    const [refreshed] = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.id, open));
    expect(refreshed.lastAlertAt!.getTime()).toBeGreaterThan(minutesAgo(5).getTime());
  });

  it("leaves a long outage alone when its failure incident was resolved by a person and only an SSL incident is open", async () => {
    const t = await tenant();
    await failing(t, { downMinutesAgo: 3 * 24 * 60 });
    await incident(t, { alertMinutesAgo: 3 * 24 * 60 - 5, createdMinutesAgo: 3 * 24 * 60 - 5, status: "resolved" });
    await incident(t, { alertMinutesAgo: 2 * 24 * 60, createdMinutesAgo: 2 * 24 * 60, type: "ssl_expiring" });
    expect(await sweepAndProcess()).toBe(0);
    const rows = await monitorIncidents(t);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.status !== "resolved")).toHaveLength(1);
  });

  it("never backfills an outage older than the recovery window that has no open incident", async () => {
    const t = await tenant();
    await failing(t, { downMinutesAgo: 3 * 24 * 60 });
    expect(await sweepAndProcess()).toBe(0);
  });

  it("is idempotent with the worker's own signal for the same check", async () => {
    const t = await tenant();
    const checkedAt = await failing(t);
    // The regional worker already signalled this check (same firedAt, so same job id and the same alert).
    await processSreBackgroundAlertTriageJob({ sourceFailure: { sourceType: "monitor", sourceId: t.monitorId, type: "monitor_failure", message: "down", firedAt: checkedAt.toISOString() } });
    expect(await sweepAndProcess()).toBe(0);
    const [only, ...rest] = await monitorIncidents(t);
    expect(rest).toHaveLength(0);
    expect(only.alertCount).toBe(1);
  });

  it("auto-resolves the incident it opened once the monitor recovers", async () => {
    const t = await tenant();
    await failing(t, { downMinutesAgo: 30 });
    await sweepAndProcess();
    const [first] = await monitorIncidents(t);
    // Recovery: its signal was lost, so the recovery reconcile resolves it.
    await setMonitor(t, "up", 0.5);
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: t.monitorId, status: "up", isUp: true, consecutiveSuccessCount: 1 });
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(first.id))[first.id]).toBe("resolved");
  });
});

describe("control-plane signals", () => {
  const failureMock = enqueueSreSourceFailure as jest.Mock;
  const recoveryMock = triageQueue.enqueueSreSourceRecovery as jest.Mock;
  const incidentOnly = { enabled: false, incidentEnabled: true, failureThreshold: 1, autoResolveIncident: true, notificationProviders: [] };

  // Incidents only: AI triage has its own tests.
  beforeEach(() => {
    process.env.SRE_AUTOMATION_ENABLED = "false";
  });

  /** Writes a signal as the monitor-control process does. */
  async function signal(t: Tenant, kind: "failure" | "recovery", observedAt: Date, createdAt = new Date()) {
    await mockDatabase.insert(schema.monitorIncidentSignals).values({ monitorId: t.monitorId, kind, message: kind === "failure" ? "Monitor is down in 2/2 locations" : null, observedAt, createdAt });
  }
  const pending = async () =>
    (await mockDatabase.select().from(schema.monitorIncidentSignals)).filter((row) => row.processedAt === null).map((row) => row.kind);

  /** One real tick, then every job it queued, in order, through the real processor. */
  async function tick() {
    const jobs: unknown[] = [];
    failureMock.mockImplementation(async (sourceFailure: unknown) => ({ id: jobs.push({ sourceFailure }) }));
    recoveryMock.mockImplementation(async (sourceRecovery: unknown) => ({ id: jobs.push({ sourceRecovery }) }));
    const result = await sweepSreIncidents();
    for (const job of jobs) await processSreBackgroundAlertTriageJob(job);
    return { result, jobs };
  }
  const incidents = (t: Tenant) => mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.organizationId, t.orgId));
  async function timelineStates(incidentId: string) {
    const rows = await mockDatabase.select().from(schema.sreIncidentTimelineEvents).where(eq(schema.sreIncidentTimelineEvents.incidentId, incidentId));
    return rows.map((row) => (row.eventData as { state?: string }).state);
  }

  it("opens and resolves the incident of an outage that ended before the tick", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 0.5, incidentOnly);
    await signal(t, "failure", minutesAgo(1), minutesAgo(1));
    await signal(t, "recovery", minutesAgo(0.5));
    await tick();
    const [only, ...rest] = await incidents(t);
    expect(rest).toHaveLength(0);
    expect(only).toMatchObject({ status: "resolved", alertCount: 1 });
    expect(await pending()).toEqual([]);
    // The rows are spent: the next tick queues nothing.
    expect((await tick()).jobs).toEqual([]);
  });

  it.each([
    ["acknowledged", { acked: true }, incidentOnly],
    ["autoResolveIncident: false", {}, { ...incidentOnly, autoResolveIncident: false }],
  ])("notes the recovery on an incident it must leave open (%s)", async (_name, opts, alertConfig) => {
    const t = await tenant();
    const id = await incident(t, { alertMinutesAgo: 10, ...opts });
    await setMonitor(t, "up", 1, alertConfig);
    await signal(t, "recovery", minutesAgo(1));
    await tick();
    expect((await statusOf(id))[id]).not.toBe("resolved");
    expect(await timelineStates(id)).toContain("recovered");
  });

  it("counts each reminder once, and does not signal the same outage again for a later check", async () => {
    const t = await tenant();
    await mockDatabase
      .update(schema.monitors)
      .set({ status: "down", lastStatusChangeAt: minutesAgo(10), lastCheckAt: minutesAgo(1), alertConfig: incidentOnly as never })
      .where(eq(schema.monitors.id, t.monitorId));
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: t.monitorId, checkedAt: minutesAgo(1), status: "down", isUp: false, consecutiveFailureCount: 9, alertsSentForFailure: 1 });
    await signal(t, "failure", minutesAgo(9));
    expect((await tick()).result).toMatchObject({ relayed: 1, signalled: 0 });
    expect(await incidents(t)).toMatchObject([{ alertCount: 1 }]);
    await signal(t, "failure", minutesAgo(4));
    await tick();
    await tick();
    expect(await incidents(t)).toMatchObject([{ alertCount: 2 }]);
  });

  it("signals the failure itself when a relayed one never reached an incident", async () => {
    const t = await tenant();
    await mockDatabase
      .update(schema.monitors)
      .set({ status: "down", lastStatusChangeAt: minutesAgo(10), lastCheckAt: minutesAgo(1), alertConfig: incidentOnly as never })
      .where(eq(schema.monitors.id, t.monitorId));
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: t.monitorId, checkedAt: minutesAgo(1), status: "down", isUp: false, consecutiveFailureCount: 9, alertsSentForFailure: 1 });
    await mockDatabase.insert(schema.monitorIncidentSignals).values({ monitorId: t.monitorId, kind: "failure", observedAt: minutesAgo(9), createdAt: minutesAgo(9), processedAt: minutesAgo(8) });
    expect((await tick()).result).toMatchObject({ relayed: 0, signalled: 1 });
    expect(await incidents(t)).toHaveLength(1);
  });

  it("queues a failure before its recovery when the failure was written later", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 0.5, incidentOnly);
    await signal(t, "recovery", minutesAgo(1), minutesAgo(0.9));
    await signal(t, "failure", minutesAgo(2), minutesAgo(0.5));
    expect((await tick()).jobs).toMatchObject([{ sourceFailure: { sourceId: t.monitorId } }, { sourceRecovery: { sourceId: t.monitorId } }]);
  });

  it("counts a reminder that arrives with the recovery before resolving, and still resolves when the recovery signal was lost", async () => {
    const t = await tenant();
    const id = await incident(t, { alertMinutesAgo: 10 });
    await setMonitor(t, "up", 0.5, incidentOnly);
    const before = (await incidents(t))[0].alertCount;
    await signal(t, "failure", minutesAgo(2));
    expect((await tick()).result).toMatchObject({ reconciled: 0, relayed: 1 });
    expect((await incidents(t))[0].alertCount).toBe(before + 1);
    await mockDatabase.update(schema.monitorIncidentSignals).set({ processedAt: minutesAgo(6) });
    await tick();
    expect((await statusOf(id))[id]).toBe("resolved");
  });

  it("counts a failure once when the relay was down for longer than the settle time", async () => {
    const t = await tenant();
    await mockDatabase
      .update(schema.monitors)
      .set({ status: "down", lastStatusChangeAt: minutesAgo(20), lastCheckAt: minutesAgo(1), alertConfig: incidentOnly as never })
      .where(eq(schema.monitors.id, t.monitorId));
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: t.monitorId, checkedAt: minutesAgo(1), status: "down", isUp: false, consecutiveFailureCount: 9, alertsSentForFailure: 1 });
    await signal(t, "failure", minutesAgo(19), minutesAgo(19));
    expect((await tick()).result).toMatchObject({ relayed: 1, signalled: 0 });
    expect(await incidents(t)).toMatchObject([{ alertCount: 1 }]);
  });

  it("keeps every signal, in order, while the queue is unreachable", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 0.5, incidentOnly);
    await signal(t, "failure", minutesAgo(1), minutesAgo(1));
    await signal(t, "recovery", minutesAgo(0.5));
    failureMock.mockRejectedValueOnce(new Error("redis down"));
    expect(await relayControlPlaneSignals()).toBe(0);
    expect(recoveryMock).not.toHaveBeenCalled();
    expect(await pending()).toEqual(["failure", "recovery"]);
    expect((await tick()).jobs).toMatchObject([{ sourceFailure: { sourceId: t.monitorId } }, { sourceRecovery: { sourceId: t.monitorId } }]);
  });

  it("holds the signals of an organization that is pending deletion", async () => {
    const t = await tenant();
    await signal(t, "failure", minutesAgo(1));
    await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${t.orgId}`;
    expect(await relayControlPlaneSignals()).toBe(0);
    await client`UPDATE organization SET deletion_requested_at = NULL WHERE id = ${t.orgId}`;
    expect(await relayControlPlaneSignals()).toBe(1);
  });

  it("leaves the signals of a monitor that is being deleted alone", async () => {
    const t = await tenant();
    await signal(t, "recovery", minutesAgo(1));
    await client`UPDATE monitors SET deleting_at = now() WHERE id = ${t.monitorId}`;
    expect(await relayControlPlaneSignals()).toBe(0);
    expect(recoveryMock).not.toHaveBeenCalled();
  });

  it("leaves signals older than two days alone, and stops at its deadline", async () => {
    const t = await tenant();
    await signal(t, "failure", minutesAgo(3 * 24 * 60), minutesAgo(3 * 24 * 60));
    expect(await relayControlPlaneSignals()).toBe(0);
    await signal(t, "failure", minutesAgo(1));
    expect(await relayControlPlaneSignals(new Date(), Date.now() - 1)).toBe(0);
    expect(await relayControlPlaneSignals()).toBe(1);
  });
});

describe("re-triage", () => {
  it("picks only open automatic incidents whose only automatic run failed stale, and only once", async () => {
    const t = await tenant();
    const eligible = await incident(t, { withAlert: false });
    await staleAuto(t, eligible);
    const deadRunning = await incident(t, { withAlert: false });
    await run(t, deadRunning, { status: "running", startedMinutesAgo: 30 });
    const otherError = await incident(t, { withAlert: false });
    await run(t, otherError, { status: "failed", errorCode: "provider_error" });
    const manualRun = await incident(t, { withAlert: false });
    await run(t, manualRun, { origin: "manual", status: "failed", errorCode: "stale_run" });
    const twoAuto = await incident(t, { withAlert: false });
    await staleAuto(t, twoAuto);
    await run(t, twoAuto, { status: "failed", errorCode: "provider_error" });
    const resolved = await incident(t, { withAlert: false, status: "resolved" });
    await staleAuto(t, resolved);
    const byPerson = await incident(t, { withAlert: false, manual: true });
    await staleAuto(t, byPerson);
    const old = await incident(t, { withAlert: false, createdMinutesAgo: 3 * 24 * 60 });
    await staleAuto(t, old);
    const noRun = await incident(t, { withAlert: false });

    expect(await retriageStaleRuns()).toBe(2);
    const started = startMock.mock.calls.map(([input]) => input.incidentId).sort();
    expect(started).toEqual([eligible, deadRunning].sort());
    expect(startMock.mock.calls[0][0]).toMatchObject({ organizationId: t.orgId, projectId: t.projectId, origin: "auto" });
    expect(await runRows(noRun)).toHaveLength(0);

    // The retry runs (its row now counts as a second automatic run), then dies stale too: never picked again.
    for (const id of [eligible, deadRunning]) {
      await mockDatabase.update(schema.sreInvestigationRuns).set({ status: "failed", startedAt: minutesAgo(30), agentStateSnapshot: { errorCode: "stale_run" } }).where(eq(schema.sreInvestigationRuns.incidentId, id));
    }
    startMock.mockClear();
    expect(await retriageStaleRuns()).toBe(0);
    expect(startMock).not.toHaveBeenCalled();
  });

  it("ignores runs recorded under another project of the organization", async () => {
    const t = await tenant();
    const id = await incident(t, { withAlert: false });
    await staleAuto(t, id);
    const [other] = await mockDatabase.insert(schema.projects).values({ organizationId: t.orgId, name: "Other" }).returning();
    await run({ ...t, projectId: other.id }, id, { origin: "manual", status: "completed" });
    expect(await retriageStaleRuns()).toBe(1);
  });

  it("skips incidents that already have a completed run or a live running one", async () => {
    const t = await tenant();
    const completedManual = await incident(t, { withAlert: false });
    await staleAuto(t, completedManual);
    await run(t, completedManual, { origin: "manual", status: "completed" });
    const liveManual = await incident(t, { withAlert: false });
    await staleAuto(t, liveManual);
    await run(t, liveManual, { origin: "manual", status: "running", startedMinutesAgo: 1 });
    expect(await retriageStaleRuns()).toBe(0);
    expect(startMock).not.toHaveBeenCalled();
  });

  it("stays scoped to the incident's own organization and project", async () => {
    const a = await tenant();
    const b = await tenant();
    const aId = await incident(a, { withAlert: false });
    await staleAuto(a, aId);
    const bId = await incident(b, { withAlert: false });
    await staleAuto(b, bId);
    await retriageStaleRuns();
    const calls = startMock.mock.calls.map(([input]) => [input.incidentId, input.organizationId]);
    expect(calls).toEqual(expect.arrayContaining([[aId, a.orgId], [bId, b.orgId]]));
  });

  it("starts nothing when the organization is over its daily token cap", async () => {
    const t = await tenant();
    const id = await incident(t, { withAlert: false });
    await staleAuto(t, id);
    (sreDailyTokenLimitResponse as jest.Mock).mockResolvedValueOnce({ status: 429 });
    expect(await retriageStaleRuns()).toBe(0);
    expect(startMock).not.toHaveBeenCalled();
  });

  it("starts nothing when automation is off or the AI provider is not configured", async () => {
    const t = await tenant();
    const id = await incident(t, { withAlert: false });
    await staleAuto(t, id);
    delete process.env.SRE_AUTOMATION_ENABLED;
    expect(await retriageStaleRuns()).toBe(0);
    process.env.SRE_AUTOMATION_ENABLED = "true";
    (validateAIConfiguration as jest.Mock).mockImplementation(() => {
      throw new Error("no key");
    });
    expect(await retriageStaleRuns()).toBe(0);
    expect(startMock).not.toHaveBeenCalled();
  });
});

describe("failStaleSreRuns", () => {
  it("fails only old running runs, including manual ones that no incident view would touch", async () => {
    const t = await tenant();
    const manual = await incident(t, { withAlert: false, manual: true });
    await run(t, manual, { origin: "manual", status: "running", startedMinutesAgo: 30 });
    const live = await incident(t, { withAlert: false });
    await run(t, live, { status: "running", startedMinutesAgo: 1 });
    const done = await incident(t, { withAlert: false });
    await run(t, done, { status: "completed", startedMinutesAgo: 30 });

    expect(await failStaleSreRuns()).toBe(1);
    const [failed] = await runRows(manual);
    expect(failed).toMatchObject({ status: "failed", agentStateSnapshot: { errorCode: "stale_run" } });
    expect(failed.completedAt).not.toBeNull();
    expect((await runRows(live))[0].status).toBe("running");
    expect((await runRows(done))[0].status).toBe("completed");
    expect(await failStaleSreRuns()).toBe(0);
  });
});

describe("sweepSreIncidents", () => {
  it("fails a dead running automatic run first, so re-triage retries it in the same tick", async () => {
    const t = await tenant();
    const id = await incident(t, { withAlert: false });
    await run(t, id, { status: "running", startedMinutesAgo: 30 });
    expect(await sweepSreIncidents()).toEqual({ failedStale: 1, announced: 0, reconciled: 0, retriaged: 1, requeued: 0, relayed: 0, signalled: 0 });
  });

  it("runs both branches end to end", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const recovered = await incident(t, { alertMinutesAgo: 30 });
    const retry = await incident(t, { withAlert: false });
    await staleAuto(t, retry);
    expect(await sweepSreIncidents()).toEqual({ failedStale: 0, announced: 0, reconciled: 1, retriaged: 1, requeued: 0, relayed: 0, signalled: 0 });
    expect((await statusOf(recovered))[recovered]).toBe("resolved");
  });

  it("is off when SRE is disabled", async () => {
    process.env.SRE_ENABLED = "false";
    expect(await sweepSreIncidents()).toEqual({ skipped: "disabled" });
  });

  it("skips the tick while another replica holds the lock", async () => {
    const t = await tenant();
    await setMonitor(t, "up", 10);
    const id = await incident(t, { alertMinutesAgo: 30 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => (acquired = resolve));
    const other = client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(7311, hashtext('sre-incident-sweep'))`;
      acquired();
      await held;
    });
    await ready;
    try {
      expect(await sweepSreIncidents()).toEqual({ skipped: "locked" });
      expect((await statusOf(id))[id]).toBe("triggered");
    } finally {
      release();
      await other;
    }
    expect(await sweepSreIncidents()).toEqual({ failedStale: 0, announced: 0, reconciled: 1, retriaged: 0, requeued: 0, relayed: 0, signalled: 0 });
  });
});

// Runs the candidate SELECTs of a sweep through EXPLAIN on a table shape like production: many incidents, most
// resolved or old, 60k investigation runs, a few hundred open recent ones. Set SWEEP_EXPLAIN=1 to print the plans.
it("candidate queries reach investigation runs only through an index", async () => {
  const t = await tenant();
  await client.unsafe(`
    INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, alert_count, last_alert_at, created_at, updated_at)
    SELECT gen_random_uuid(), 100000 + g, '${t.orgId}', '${t.projectId}', 't', 'sev2',
      CASE WHEN g % 20 = 0 THEN 'triggered' ELSE 'resolved' END, 1, now() - interval '1 hour',
      CASE WHEN g % 20 = 0 AND g % 40 <> 0 THEN now() - interval '1 hour' ELSE now() - interval '10 days' END, now()
    FROM generate_series(1, 20000) g`);
  await client.unsafe(`
    INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, dedup_key, severity, status, source_type, source_id, title, fired_at)
    SELECT gen_random_uuid(), '${t.orgId}', '${t.projectId}', md5(i.id::text) || md5(i.id::text), '${t.projectId}:monitor:${t.monitorId}:monitor_failure', 'sev2', 'firing', 'monitor', '${t.monitorId}', 'API: Monitor down', now() - interval '1 hour'
    FROM sre_incidents i WHERE i.incident_number > 100000 AND i.status = 'triggered'`);
  await client.unsafe(`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) SELECT gen_random_uuid(), i.id, e.id, 'trigger' FROM sre_incidents i JOIN sre_alert_events e ON e.fingerprint_hash = md5(i.id::text) || md5(i.id::text)`);
  // Three runs per incident (60k): a stale automatic run for the open ones, so they are real candidates.
  await client.unsafe(`
    INSERT INTO sre_investigation_runs (id, organization_id, project_id, incident_id, agent_type, status, model_id, origin, started_at, agent_state_snapshot)
    SELECT gen_random_uuid(), i.organization_id, i.project_id, i.id, 'triage',
      CASE WHEN n = 1 AND i.status = 'triggered' THEN 'failed' ELSE 'completed' END, 'm',
      CASE WHEN n = 1 THEN 'auto' ELSE 'manual' END, now() - interval '1 hour',
      CASE WHEN n = 1 AND i.status = 'triggered' THEN '{"errorCode":"stale_run"}'::jsonb END
    FROM sre_incidents i CROSS JOIN generate_series(1, 3) n
    WHERE i.incident_number > 100000 AND (i.status = 'resolved' OR n = 1)`);
  await client.unsafe(`
    INSERT INTO sre_investigation_runs (id, organization_id, project_id, incident_id, agent_type, status, model_id, origin, started_at)
    SELECT gen_random_uuid(), i.organization_id, i.project_id, i.id, 'triage', 'completed', 'm', 'manual', now() - interval '2 hours'
    FROM sre_incidents i CROSS JOIN generate_series(1, 2) n WHERE i.incident_number > 100000 AND i.status = 'resolved'`);
  await client.unsafe("ANALYZE");
  const [{ runCount }] = await client`SELECT count(*)::int AS "runCount" FROM sre_investigation_runs`;
  expect(runCount).toBeGreaterThan(50_000);
  captured.length = 0;
  // The monitor is still down, so the recovery branch leaves the open incidents for the re-triage branch to see.
  await sweepSreIncidents();
  await setMonitor(t, "up", 10);
  const selects = captured.filter(({ query }) => /^\s*select/i.test(query) && /sre_incidents/.test(query) && /random\(\)/i.test(query));
  expect(selects.length).toBe(4);
  for (const { query, params } of selects) {
    const plan = (await client.unsafe(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${query}`, params as never[])).map((row) => String(row["QUERY PLAN"])).join("\n");
    if (process.env.SWEEP_EXPLAIN) console.log(`${query.trim().slice(0, 80)}...\n${plan}`);
    expect(plan).not.toMatch(/Seq Scan on sre_investigation_runs/);
  }
  // The stale-run update: planned without ANALYZE so it changes nothing.
  const staleUpdate = captured.find(({ query }) => /^\s*update "sre_investigation_runs"/i.test(query) && /limit/i.test(query));
  expect(staleUpdate).toBeDefined();
  const updatePlan = (await client.unsafe(`EXPLAIN (COSTS OFF) ${staleUpdate!.query}`, staleUpdate!.params as never[])).map((row) => String(row["QUERY PLAN"])).join("\n");
  expect(updatePlan).not.toMatch(/Seq Scan on sre_investigation_runs/);
});

describe("an automatically resolved incident that a person reopened", () => {
  /** Resolved by the sweep (the check recovered 10 minutes ago), then set back to Investigating by hand. */
  async function reopened(t: Tenant, source: "monitor" | "job") {
    if (source === "monitor") await setMonitor(t, "up", 10);
    else await jobRun(t, "passed", 10);
    const id = await incident(t, { source, alertMinutesAgo: 30 });
    expect(await reconcileRecoveries()).toBe(1);
    const [person] = await mockDatabase.insert(schema.user).values({ name: "On call", email: `${randomUUID()}@example.com` }).returning();
    const edited = await editIncident({ organizationId: t.orgId, projectId: t.projectId, userId: person.id }, { id, status: "investigating" });
    expect(edited.success).toBe(true);
    return id;
  }

  it.each(["monitor", "job"] as const)("stays open: the recovery of its %s from before the reopen does not end it again", async (source) => {
    const t = await tenant();
    const id = await reopened(t, source);
    captured.length = 0;
    expect(await reconcileRecoveries()).toBe(0);
    expect((await statusOf(id))[id]).toBe("investigating");
    // Not even picked, so it holds no batch slot.
    expect(captured.some(({ query }) => /update "sre_incidents"/i.test(query))).toBe(false);
    // The worker's own signal for that old recovery, arriving late.
    await processSreBackgroundAlertTriageJob({
      sourceRecovery: { sourceType: source, sourceId: source === "monitor" ? t.monitorId : t.jobId, recoveredAt: minutesAgo(9).toISOString() },
    });
    expect((await statusOf(id))[id]).toBe("investigating");
  });

  it("ignores a routine job pass after reopen until a fresh failure recovers", async () => {
    const t = await tenant();
    await jobRun(t, "failed", 30);
    const id = await reopened(t, "job");
    await jobRun(t, "passed", -1);
    expect(await reconcileRecoveries()).toBe(0);
    expect((await statusOf(id))[id]).toBe("investigating");
    await jobRun(t, "failed", -2);
    await jobRun(t, "passed", -3);
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
  });

  it("ends by itself once the check fails and recovers again", async () => {
    const t = await tenant();
    const id = await reopened(t, "monitor");
    const later = (seconds: number) => new Date(Date.now() + seconds * 1000);
    await mockDatabase.update(schema.sreAlertEvents).set({ status: "firing", firedAt: later(1) }).where(eq(schema.sreAlertEvents.sourceId, t.monitorId));
    await mockDatabase.update(schema.sreIncidents).set({ alertCount: 1, lastAlertAt: later(1) }).where(eq(schema.sreIncidents.id, id));
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: later(2) }).where(eq(schema.monitors.id, t.monitorId));
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
  });

  it("ends by itself when it was reopened while the check was still down", async () => {
    const t = await tenant();
    const id = await reopened(t, "monitor");
    await mockDatabase.update(schema.sreAlertEvents).set({ status: "firing" }).where(eq(schema.sreAlertEvents.sourceId, t.monitorId));
    await mockDatabase.update(schema.monitors).set({ status: "up", lastStatusChangeAt: new Date(Date.now() + 2000) }).where(eq(schema.monitors.id, t.monitorId));
    expect(await reconcileRecoveries()).toBe(1);
    expect((await statusOf(id))[id]).toBe("resolved");
  });
});
