/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real Postgres; storage, schedulers, Redis, billing, email and audit are mocked.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
const queries: string[] = [];
const mockDeleteReports = jest.fn();
const mockDeletePrefix = jest.fn();
const mockUnscheduleJob = jest.fn();
const mockUnscheduleMonitor = jest.fn();
const mockSignal = jest.fn();
const mockTrigger = jest.fn();
const mockPolarGet = jest.fn();
const mockPolarUpdate = jest.fn();
const mockPolarRevoke = jest.fn();
const mockFlush = jest.fn();
const mockSend = jest.fn();
const mockAudit = jest.fn();
const mockAdminAudit = jest.fn();
let mockEmailConfigured = false;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/s3-cleanup", () => ({
  createS3CleanupService: () => ({
    getRunArtifactInputs: () => [], deleteReports: (...a: unknown[]) => mockDeleteReports(...a),
    deletePrefix: (...a: unknown[]) => mockDeletePrefix(...a), bucket: (n: string) => n, destroy: () => undefined,
  }),
}));
jest.mock("@/lib/job-scheduler", () => ({ deleteScheduledJob: (...a: unknown[]) => mockUnscheduleJob(...a), scheduleJob: jest.fn().mockResolvedValue("sched") }));
jest.mock("@/lib/monitor-scheduler", () => ({ deleteScheduledMonitor: (...a: unknown[]) => mockUnscheduleMonitor(...a), removeScheduledMonitor: (...a: unknown[]) => mockUnscheduleMonitor(...a) }));
jest.mock("@/lib/monitor-schedule-reconcile", () => ({ reconcileMonitorSchedule: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/execution/trial-lifecycle", () => ({ unscheduleMonitors: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/cancellation-service", () => ({ RUN_CANCELLATION_MARKER: "Cancellation requested by user", setCancellationSignal: (...a: unknown[]) => mockSignal(...a) }));
jest.mock("./queue", () => ({ triggerDeletion: (...a: unknown[]) => mockTrigger(...a) }));
jest.mock("@/lib/billing/polar-client", () => ({
  createPolarClient: () => ({
    subscriptions: { get: (...a: unknown[]) => mockPolarGet(...a), update: (...a: unknown[]) => mockPolarUpdate(...a), revoke: (...a: unknown[]) => mockPolarRevoke(...a) },
    customers: { getState: jest.fn().mockResolvedValue({ active_subscriptions: [] }) },
  }),
}));
jest.mock("@/lib/services/polar-usage.service", () => ({ polarUsageService: { flushOrganizationUsage: (...a: unknown[]) => mockFlush(...a) }, CLOSED_USAGE_PERIOD_ERROR: "closed" }));
const mockPlan = jest.fn();
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: { getOrganizationPlan: (...a: unknown[]) => mockPlan(...a) } }));
jest.mock("@/lib/email-service", () => ({
  isEmailConfigured: () => mockEmailConfigured,
  EmailService: { getInstance: () => ({ sendEmailToMultiple: (...a: unknown[]) => mockSend(...a) }) },
}));
jest.mock("@/lib/email-renderer", () => ({ renderOrganizationDeletionEmail: async (p: { kind: string }) => ({ subject: `s-${p.kind}`, html: "h", text: "t" }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a), logAdminEvent: (...a: unknown[]) => mockAdminAudit(...a) }));
process.env.DELETION_BATCH_PAUSE_MS = "0";
import { cancelOrganizationDeletion, continueQuiescing, quiesceOrganization, purgeOrganizationNow, requestOrganizationDeletion, retryPendingBillingCancels } from "./organization";
import { restoreProject, softDeleteProject } from "./project";
import { runDeletion } from "./runner";
import { enqueueOrphanedDeletions } from "./jobs";
import { sendDueReminders } from "./notices";
import { clearDeletionStateCache, isOrgPendingDeletion, isProjectDeleted } from "./org-state";

const name = `tenant_deletion_${randomUUID().replaceAll("-", "")}`;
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
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 8, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (q) => { queries.push(q); } } });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const ok = { success: true, failedObjects: [] };
beforeEach(async () => {
  await client`UPDATE deletion_jobs SET state = 'completed' WHERE state <> 'completed'`;
  await client`UPDATE organization SET deletion_meta = deletion_meta - 'billingReinstatePending' WHERE deletion_meta ? 'billingReinstatePending'`;
  await client`UPDATE organization SET deletion_requested_at = NULL, deletion_purge_after = NULL WHERE deletion_requested_at IS NOT NULL`; // earlier tests' pending orgs must not join sweeps
  for (const m of [mockDeleteReports, mockDeletePrefix, mockUnscheduleJob, mockUnscheduleMonitor, mockSignal, mockTrigger, mockPolarGet, mockPolarUpdate, mockPolarRevoke, mockFlush, mockSend, mockAudit, mockAdminAudit]) m.mockReset();
  mockAudit.mockResolvedValue(undefined);
  mockAdminAudit.mockResolvedValue(undefined);
  mockDeleteReports.mockResolvedValue(ok);
  mockDeletePrefix.mockResolvedValue(ok);
  mockUnscheduleJob.mockResolvedValue(true);
  mockUnscheduleMonitor.mockResolvedValue(true);
  mockSignal.mockResolvedValue(undefined);
  mockTrigger.mockResolvedValue(undefined);
  mockFlush.mockResolvedValue({ synced: 0, pending: 0 });
  mockPlan.mockReset();
  mockPlan.mockResolvedValue({ maxMonitors: 1000, maxStatusPages: 1000 });
  mockSend.mockResolvedValue({ sentCount: 1, failedAddresses: [], skippedAddresses: [] });
  mockEmailConfigured = false;
  process.env.SELF_HOSTED = "true";
  Reflect.deleteProperty(process.env, "POLAR_ACCESS_TOKEN");
  clearDeletionStateCache();
  queries.length = 0;
});

async function seedOrg(options: { projects?: number; subscription?: string } = {}) {
  const [owner] = await mockDatabase.insert(schema.user).values({ name: "Owner", email: `${randomUUID()}@example.test` }).returning();
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Acme", createdAt: new Date(), ...(options.subscription ? { subscriptionId: options.subscription, polarCustomerId: `cus_${randomUUID()}`, subscriptionPlan: "plus", subscriptionStatus: "active" } : {}) }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId: org.id, userId: owner.id, role: "org_owner", createdAt: new Date() });
  const projectIds: string[] = [];
  for (let i = 0; i < (options.projects ?? 1); i++) {
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: `P${i}`, isDefault: i === 0 }).returning();
    projectIds.push(project.id);
  }
  return { orgId: org.id, ownerId: owner.id, projectId: projectIds[0], projectIds };
}

async function seedJob(orgId: string, projectId: string, runCount: number) {
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: orgId, projectId, name: "Job" }).returning();
  await client`INSERT INTO runs (id, job_id, project_id, status, trigger) SELECT uuidv7(), ${job.id}, ${projectId}, 'passed', 'manual' FROM generate_series(1, ${runCount})`;
  await client`INSERT INTO reports (id, entity_type, entity_id, report_path, status) SELECT uuidv7(), 'job', id::text, id::text || '/report', 'passed' FROM runs WHERE job_id = ${job.id}`;
  return job.id;
}

async function seedMonitor(orgId: string, projectId: string, resultCount: number) {
  const [monitor] = await mockDatabase.insert(schema.monitors).values({ organizationId: orgId, projectId, name: "M", type: "website", target: "https://example.test" }).returning();
  await client`INSERT INTO monitor_results (id, monitor_id, checked_at, location, status, is_up, is_status_change, consecutive_failure_count, consecutive_success_count, alerts_sent_for_failure, alerts_sent_for_recovery)
    SELECT uuidv7(), ${monitor.id}, now() - make_interval(secs => g), 'eu', 'up', true, false, 0, 0, 0, 0 FROM generate_series(1, ${resultCount}) g`;
  return monitor.id;
}

/** One alert per target: alert history is owned by the project and must go with it, not with the monitor or job. */
const seedAlert = (projectId: string, target: { monitorId?: string; jobId?: string }) =>
  client`INSERT INTO alert_history (id, project_id, monitor_id, job_id, type, message, target, target_type, provider, status)
    VALUES (uuidv7(), ${projectId}, ${target.monitorId ?? null}, ${target.jobId ?? null}, ${target.monitorId ? "monitor_failure" : "job_failed"}, 'm', 't', ${target.monitorId ? "monitor" : "job"}, 'email', 'sent')`;
const count = async (table: string, where: string, value: string) => Number((await client.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE ${where} = $1`, [value]))[0].n);
const orgRow = async (id: string) => (await client`SELECT * FROM organization WHERE id = ${id}`)[0];
const deletionRow = async (scope: string, targetId: string) => (await client`SELECT * FROM deletion_jobs WHERE scope = ${scope} AND target_id = ${targetId} ORDER BY created_at DESC LIMIT 1`)[0];
/** Drive a purge the way triggers would, skipping backoff waits. */
async function drive(scope: string, targetId: string, max = 400) {
  for (let i = 0; i < max; i++) {
    const row = await deletionRow(scope, targetId);
    if (row.state === "completed" || row.state === "failed") return row;
    await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = ${row.id}`;
    await runDeletion(row.id);
  }
  throw new Error("purge did not finish");
}
const makeDue = (orgId: string) => client`UPDATE organization SET deletion_purge_after = now() - interval '1 second' WHERE id = ${orgId}`;

describe("organization deletion", () => {
  it("request -> read-only window -> purge once due (happy path)", async () => {
    const seeded = await seedOrg({ projects: 2 });
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 5);
    const monitorId = await seedMonitor(seeded.orgId, seeded.projectIds[1], 20);
    await seedAlert(seeded.projectId, { jobId });
    await seedAlert(seeded.projectIds[1], { monitorId });
    const result = await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(result?.status).toBe("requested");
    const pending = await orgRow(seeded.orgId);
    expect(pending.deletion_requested_at).not.toBeNull();
    const windowDays = (new Date(pending.deletion_purge_after).getTime() - new Date(pending.deletion_requested_at).getTime()) / 86_400_000;
    expect(windowDays).toBeCloseTo(14, 1);
    expect(await isOrgPendingDeletion(seeded.orgId)).toBe(true);
    expect(mockUnscheduleJob).toHaveBeenCalledWith(jobId, expect.anything());
    expect(mockTrigger).not.toHaveBeenCalled(); // due at purge_after; the sweep triggers it then

    // Inside the window the purge refuses to delete anything, even when triggered.
    const row = await deletionRow("organization", seeded.orgId);
    expect(new Date(row.next_attempt_at).getTime()).toBeCloseTo(new Date(pending.deletion_purge_after).getTime(), -3);
    await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = ${row.id}`;
    await runDeletion(row.id);
    expect(await orgRow(seeded.orgId)).toBeDefined();
    expect(await count("runs", "job_id", jobId)).toBe(5);

    await makeDue(seeded.orgId);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(await client`SELECT 1 FROM organization WHERE id = ${seeded.orgId}`).toHaveLength(0);
    expect(await count("projects", "organization_id", seeded.orgId)).toBe(0);
    expect(await count("runs", "job_id", jobId)).toBe(0);
    expect(await count("monitor_results", "monitor_id", monitorId)).toBe(0);
    expect(await count("member", "organization_id", seeded.orgId)).toBe(0);
    expect(await count("alert_history", "project_id", seeded.projectId) + await count("alert_history", "project_id", seeded.projectIds[1])).toBe(0);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "organization_purged" }));
  });

  it("two pods requesting at once produce one pending state and one purge row", async () => {
    const seeded = await seedOrg();
    const [a, b] = await Promise.all([
      requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } }),
      requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } }),
    ]);
    expect([a?.status, b?.status].sort()).toEqual(["already", "requested"]);
    expect(await count("deletion_jobs", "target_id", seeded.orgId)).toBe(1);
  });

  it("refuses a requester who is not an owner and never changes another organization", async () => {
    const mine = await seedOrg();
    const theirs = await seedOrg();
    await expect(requestOrganizationDeletion({ organizationId: theirs.orgId, actorUserId: mine.ownerId, guard: { ownerUserId: mine.ownerId } })).rejects.toThrow("members changed");
    expect((await orgRow(theirs.orgId)).deletion_requested_at).toBeNull();
    expect(await count("deletion_jobs", "target_id", theirs.orgId)).toBe(0);
  });

  it("cancel during the window: purge never runs, schedules come back, failed rows do not block a new request", async () => {
    const seeded = await seedOrg();
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 3);
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    const row = await deletionRow("organization", seeded.orgId);
    await client`UPDATE deletion_jobs SET state = 'failed' WHERE id = ${row.id}`;
    await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect((await orgRow(seeded.orgId)).deletion_requested_at).toBeNull();
    expect((await deletionRow("organization", seeded.orgId)).state).toBe("completed");
    await makeDue(seeded.orgId); // no longer pending: due-ness is irrelevant
    await runDeletion(row.id);
    expect(await count("runs", "job_id", jobId)).toBe(3);
    expect(await client`SELECT 1 FROM organization WHERE id = ${seeded.orgId}`).toHaveLength(1);
    // A second request after cancel works (the closed row no longer holds the unique slot).
    expect((await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } }))?.status).toBe("requested");
    expect(await count("deletion_jobs", "target_id", seeded.orgId)).toBe(2);
  });

  it("cancel re-anchors heartbeats so pings ignored while pending do not become a missed run", async () => {
    const seeded = await seedOrg();
    const old = "2026-01-01T00:00:00.000Z";
    const [heartbeat] = await mockDatabase.insert(schema.monitors).values({
      organizationId: seeded.orgId, projectId: seeded.projectId, name: "hb", type: "heartbeat", target: "", frequencyMinutes: 60, status: "up",
      heartbeatState: { anchorAt: old, lastPingAt: old, pingSeq: 2 },
    }).returning();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    const [row] = await client<{ state: { anchorAt: string; pingSeq: number } }[]>`SELECT heartbeat_state AS state FROM monitors WHERE id = ${heartbeat.id}`;
    expect(row.state.pingSeq).toBe(2);
    expect(Date.now() - new Date(row.state.anchorAt).getTime()).toBeLessThan(60_000);
  });

  it("cancel is refused for an owner who has left meanwhile, so no active organization is left without members", async () => {
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await client`DELETE FROM member WHERE organization_id = ${seeded.orgId}`;
    await expect(cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).rejects.toMatchObject({ status: 403 });
    expect((await orgRow(seeded.orgId)).deletion_requested_at).not.toBeNull();
  });

  it("cancel is refused once the window is over or the purge has started", async () => {
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    await expect(cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).rejects.toMatchObject({ code: "PURGE_STARTED" });
    await client`UPDATE organization SET deletion_purge_after = now() + interval '1 day', deletion_meta = '{"purgeStartedAt":"2026-01-01"}' WHERE id = ${seeded.orgId}`;
    await expect(cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).rejects.toMatchObject({ code: "PURGE_STARTED" });
  });

  it("purge resumes after a crash mid-batch and finishes", async () => {
    const seeded = await seedOrg();
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 1100);
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    mockDeleteReports.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("storage down"));
    for (let i = 0; i < 40; i++) {
      const row = await deletionRow("organization", seeded.orgId);
      await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = ${row.id}`;
      await runDeletion(row.id);
      if ((await deletionRow("organization", seeded.orgId)).last_error) break;
    }
    const failed = await deletionRow("organization", seeded.orgId);
    expect(failed.state).toBe("queued");
    expect(failed.last_error).toContain("storage down");
    expect(await client`SELECT 1 FROM organization WHERE id = ${seeded.orgId}`).toHaveLength(1); // rows kept
    expect(Number(await count("runs", "job_id", jobId))).toBeGreaterThan(0);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(await client`SELECT 1 FROM organization WHERE id = ${seeded.orgId}`).toHaveLength(0);
  });

  it("a storage failure that reports unsuccessful keeps the rows and retries", async () => {
    const seeded = await seedOrg();
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 10);
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    mockDeleteReports.mockResolvedValue({ success: false, failedObjects: [] });
    for (let i = 0; i < 12; i++) {
      const row = await deletionRow("organization", seeded.orgId);
      await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = ${row.id}`;
      await runDeletion(row.id);
      if ((await deletionRow("organization", seeded.orgId)).attempts > 0) break;
    }
    expect(await count("runs", "job_id", jobId)).toBe(10);
    mockDeleteReports.mockResolvedValue(ok);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
  });

  it("purges a large tenant in bounded batches with a bounded statement count", async () => {
    const seeded = await seedOrg({ projects: 2 });
    await seedJob(seeded.orgId, seeded.projectId, 2500);
    await seedMonitor(seeded.orgId, seeded.projectIds[1], 3000);
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    queries.length = 0;
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(await count("runs", "project_id", seeded.projectId)).toBe(0);
    expect(queries.length).toBeLessThan(400); // ~5500 rows / 500 per batch, a handful of statements each, never one per row
    expect(mockDeleteReports.mock.calls.length).toBeLessThan(20);
  });

  it("super-admin early purge is audited with the reason and skips the window", async () => {
    const seeded = await seedOrg();
    const other = await seedOrg();
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 4);
    const [admin] = await mockDatabase.insert(schema.user).values({ name: "Admin", email: `${randomUUID()}@example.test`, role: "super_admin" }).returning();
    const outcome = await purgeOrganizationNow({ organizationId: seeded.orgId, adminUserId: admin.id, reason: "legal erasure request" });
    expect(outcome?.wasPending).toBe(false);
    expect(mockAdminAudit).toHaveBeenCalledWith(admin.id, "organization_purge_now", seeded.orgId, "organization", seeded.orgId, expect.objectContaining({ reason: "legal erasure request" }), expect.anything());
    expect(mockTrigger).toHaveBeenCalledWith(expect.any(String), 0);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(await count("runs", "job_id", jobId)).toBe(0);
    expect(await client`SELECT 1 FROM organization WHERE id = ${other.orgId}`).toHaveLength(1); // tenancy
  });

  it("the sweep recreates a missing purge row for a pending organization", async () => {
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await client`DELETE FROM deletion_jobs WHERE target_id = ${seeded.orgId}`;
    expect(await enqueueOrphanedDeletions()).toBeGreaterThanOrEqual(1);
    expect(await count("deletion_jobs", "target_id", seeded.orgId)).toBe(1);
  });

  it("continues quiescing from the sweep and cancels queued runs", async () => {
    const seeded = await seedOrg();
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 3);
    await client`UPDATE runs SET status = 'queued' WHERE job_id = ${jobId}`;
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(await client`SELECT 1 FROM runs WHERE job_id = ${jobId} AND error_details = 'Cancellation requested by user'`).toHaveLength(3);
    await client`UPDATE organization SET deletion_meta = '{}' WHERE id = ${seeded.orgId}`;
    expect(await continueQuiescing()).toBeGreaterThanOrEqual(1);
    expect((await orgRow(seeded.orgId)).deletion_meta.quiesced).toBe(true);
  });
});

describe("organization deletion billing (Polar mocked)", () => {
  const cloud = () => { process.env.SELF_HOSTED = "false"; process.env.POLAR_ACCESS_TOKEN = "test"; process.env.POLAR_WEBHOOK_SECRET = "test"; process.env.POLAR_SERVER = "sandbox"; };

  it("cancels at period end exactly once, even with two pods, and flushes final usage", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: false, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_1" });
    await Promise.all([
      requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } }),
      requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } }),
    ]);
    expect(mockPolarUpdate).toHaveBeenCalledTimes(1);
    expect(mockPolarUpdate).toHaveBeenCalledWith("sub_1", { cancel_at_period_end: true });
    expect(mockFlush).toHaveBeenCalledWith(seeded.orgId);
    await retryPendingBillingCancels(); // settled: nothing more
    expect(mockPolarUpdate).toHaveBeenCalledTimes(1);
    expect(mockPolarRevoke).not.toHaveBeenCalled();
  });

  it("is a no-op when the subscription already shows cancel-at-period-end, and cancelling the deletion does not reinstate it", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_2" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(mockPolarUpdate).not.toHaveBeenCalled();
    await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect(mockPolarUpdate).not.toHaveBeenCalled();
  });

  it("cancelling the deletion reinstates a cancellation this flow made", async () => {
    cloud();
    mockPolarGet.mockResolvedValueOnce({ cancel_at_period_end: false, status: "active" }).mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_3" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    const outcome = await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect(outcome.billing).toBe("reinstated");
    expect(mockPolarUpdate).toHaveBeenLastCalledWith("sub_3", { cancel_at_period_end: false });
  });

  it("a provider outage while cancelling the deletion restores the organization anyway and reports it", async () => {
    cloud();
    mockPolarGet.mockResolvedValueOnce({ cancel_at_period_end: false, status: "active" }).mockRejectedValue(new Error("polar down"));
    const seeded = await seedOrg({ subscription: "sub_8" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    const outcome = await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect(outcome.billing).toBe("failed");
    expect((await orgRow(seeded.orgId)).deletion_requested_at).toBeNull();
  });

  it("a refused (too late) cancel never touches billing", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: false, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_9" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    mockPolarUpdate.mockClear();
    await makeDue(seeded.orgId);
    await expect(cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).rejects.toMatchObject({ code: "PURGE_STARTED" });
    expect(mockPolarUpdate).not.toHaveBeenCalled();
  });

  it("a provider outage at request time leaves the cancellation for the sweep to retry", async () => {
    cloud();
    mockPolarGet.mockRejectedValueOnce(new Error("polar down")).mockResolvedValue({ cancel_at_period_end: false, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_4" });
    const result = await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(result?.billing).toBe("retry");
    expect(mockPolarUpdate).not.toHaveBeenCalled();
    expect(await retryPendingBillingCancels()).toBe(1);
    expect(mockPolarUpdate).toHaveBeenCalledTimes(1);
  });

  it("the purge revokes what is left, once, before deleting the organization", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_5" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    const finished = await drive("organization", seeded.orgId);
    expect(finished.last_error).toBeNull();
    expect(finished.state).toBe("completed");
    expect(mockPolarRevoke).toHaveBeenCalledTimes(1);
    expect(mockPolarRevoke).toHaveBeenCalledWith("sub_5");
    expect(mockAdminAudit).toHaveBeenCalledWith(expect.anything(), "organization_teardown_started", seeded.orgId, "organization", seeded.orgId, expect.objectContaining({ subscriptionId: "sub_5" }));
  });

  it("a failed revoke keeps the organization and retries", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    mockPolarRevoke.mockRejectedValueOnce(new Error("boom"));
    const seeded = await seedOrg({ subscription: "sub_6" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(mockPolarRevoke).toHaveBeenCalledTimes(2);
  });

  it("self-hosted without Polar never touches billing", async () => {
    const seeded = await seedOrg({ subscription: "sub_7" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await makeDue(seeded.orgId);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(mockPolarGet).not.toHaveBeenCalled();
    expect(mockPolarRevoke).not.toHaveBeenCalled();
  });
});

describe("organization deletion emails (transport mocked)", () => {
  const sentKinds = () => mockSend.mock.calls.map((call) => (call[0] as { subject: string }).subject);

  it("sends request, 7 day and 1 day notices once each, and a completion notice", async () => {
    mockEmailConfigured = true;
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(sentKinds()).toEqual(["s-requested"]);
    await client`UPDATE organization SET deletion_requested_at = now() - interval '8 days', deletion_purge_after = now() + interval '6 days' WHERE id = ${seeded.orgId}`;
    await sendDueReminders(); await sendDueReminders();
    expect(sentKinds()).toEqual(["s-requested", "s-reminder"]);
    await client`UPDATE organization SET deletion_requested_at = now() - interval '13 days', deletion_purge_after = now() + interval '12 hours' WHERE id = ${seeded.orgId}`;
    await sendDueReminders(); await sendDueReminders();
    expect(sentKinds()).toHaveLength(3);
    await makeDue(seeded.orgId);
    await drive("organization", seeded.orgId);
    expect(sentKinds()).toEqual(["s-requested", "s-reminder", "s-reminder", "s-completed"]);
  });

  it("sends nothing without SMTP, and a failed send is retried by the next sweep", async () => {
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(mockSend).not.toHaveBeenCalled();
    mockEmailConfigured = true;
    await client`UPDATE organization SET deletion_requested_at = now() - interval '8 days', deletion_purge_after = now() + interval '6 days' WHERE id = ${seeded.orgId}`;
    mockSend.mockImplementationOnce(async (o: { recipients: string[] }) => ({ sentCount: 0, failedAddresses: o.recipients, skippedAddresses: [] }));
    await sendDueReminders();
    expect(await sendDueReminders()).toBe(1);
    // failed request email (first sweep), reminder (first sweep), request email again (second sweep)
    expect(mockSend).toHaveBeenCalledTimes(3);
  });
});

describe("request email retry", () => {
  it("the sweep sends the request email that failed at request time, once", async () => {
    mockSend.mockClear();
    mockEmailConfigured = true;
    const seeded = await seedOrg();
    mockSend.mockImplementationOnce(async (o: { recipients: string[] }) => ({ sentCount: 0, failedAddresses: o.recipients, skippedAddresses: [] }));
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect((await client`SELECT deletion_meta ? 'noticeRequested' AS sent FROM organization WHERE id = ${seeded.orgId}`)[0].sent).toBe(false);
    await sendDueReminders(); await sendDueReminders();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect((await client`SELECT deletion_meta ? 'noticeRequested' AS sent FROM organization WHERE id = ${seeded.orgId}`)[0].sent).toBe(true);
  });
});

describe("project deletion", () => {
  it("soft deletes, restores within the window, and purges after it", async () => {
    const seeded = await seedOrg({ projects: 2 });
    const projectId = seeded.projectIds[1];
    const monitorId = await seedMonitor(seeded.orgId, projectId, 5);
    const jobId = await seedJob(seeded.orgId, projectId, 4);
    const keepJob = await seedJob(seeded.orgId, seeded.projectId, 2);
    await seedAlert(projectId, { monitorId });
    await seedAlert(projectId, { jobId });
    await seedAlert(seeded.projectId, { jobId: keepJob });
    const deleted = await softDeleteProject({ projectId, actorUserId: seeded.ownerId });
    expect(deleted?.purgeAfter.getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);
    const row = (await client`SELECT status, deleted_at, purge_after FROM projects WHERE id = ${projectId}`)[0];
    expect(row.status).toBe("deleted");
    expect((await client`SELECT status FROM monitors WHERE id = ${monitorId}`)[0].status).toBe("paused");
    expect(await isProjectDeleted(projectId, { fresh: true })).toBe(true);
    expect(mockTrigger).not.toHaveBeenCalled();

    await restoreProject({ projectId, actorUserId: seeded.ownerId });
    const restored = (await client`SELECT status, deleted_at, purge_after FROM projects WHERE id = ${projectId}`)[0];
    expect([restored.status, restored.deleted_at, restored.purge_after]).toEqual(["active", null, null]);
    expect((await client`SELECT status FROM monitors WHERE id = ${monitorId}`)[0].status).toBe("pending");
    expect((await deletionRow("project", projectId)).state).toBe("completed");

    await softDeleteProject({ projectId, actorUserId: seeded.ownerId });
    // Not due yet: the purge refuses.
    const pendingRow = await deletionRow("project", projectId);
    await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = ${pendingRow.id}`;
    await runDeletion(pendingRow.id);
    expect(await count("runs", "job_id", jobId)).toBe(4);
    await client`UPDATE projects SET purge_after = now() - interval '1 second' WHERE id = ${projectId}`;
    expect((await drive("project", projectId)).state).toBe("completed");
    expect(await client`SELECT 1 FROM projects WHERE id = ${projectId}`).toHaveLength(0);
    expect(await count("runs", "job_id", jobId)).toBe(0);
    expect(await count("monitor_results", "monitor_id", monitorId)).toBe(0);
    expect(await count("runs", "job_id", keepJob)).toBe(2); // siblings untouched
    expect(await count("alert_history", "project_id", projectId)).toBe(0); // the project's alert history goes with it
    expect(await count("alert_history", "project_id", seeded.projectId)).toBe(1); // a sibling project keeps its own
    expect(await client`SELECT 1 FROM organization WHERE id = ${seeded.orgId}`).toHaveLength(1);
  });

  it("clears a long incident and agent history in batches, resumes after a failure between them, and leaves a sibling project alone", async () => {
    const seeded = await seedOrg({ projects: 2 });
    const [keep, gone] = seeded.projectIds;
    const org = seeded.orgId;
    for (const project of [keep, gone]) {
      const [agent] = await client`INSERT INTO private_agents (id, organization_id, project_id, name) VALUES (uuidv7(), ${org}, ${project}, 'agent') RETURNING id`;
      const n = project === gone ? 1200 : 3;
      const offset = project === gone ? 100 : 0;
      await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) SELECT uuidv7(), ${org}, ${project}, ${offset}::int + g, 'i', 'sev3', 'resolved' FROM generate_series(1, ${n}) g`;
      await client`INSERT INTO sre_investigation_runs (id, organization_id, project_id, incident_id, agent_type, status, model_id) SELECT uuidv7(), organization_id, project_id, id, 'triage', 'completed', 'm' FROM sre_incidents WHERE project_id = ${project}`;
      await client`UPDATE sre_incidents i SET triage_investigation_run_id = r.id FROM sre_investigation_runs r WHERE r.incident_id = i.id AND i.project_id = ${project}`;
      await client`INSERT INTO sre_evidence_items (id, organization_id, project_id, incident_id, investigation_run_id, source_type, source_uri, title, evidence_type) SELECT uuidv7(), organization_id, project_id, incident_id, id, 'native', 'x', 't', 'log' FROM sre_investigation_runs WHERE project_id = ${project}`;
      await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, event_data, actor_type, evidence_item_id) SELECT uuidv7(), incident_id, 'note', '{}', 'system', id FROM sre_evidence_items WHERE project_id = ${project}`;
      await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count, status) SELECT uuidv7(), organization_id, project_id, id, now(), '[]', 0, 'resolved' FROM sre_incidents WHERE project_id = ${project}`;
      await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, user_id, method, status) SELECT uuidv7(), organization_id, project_id, 'page', id, ${seeded.ownerId}, 'email', 'sent' FROM on_call_runs WHERE project_id = ${project}`;
      await client`INSERT INTO private_agent_jobs (id, organization_id, project_id, private_agent_id, job_class, status, authorized_by, policy_decision_hash, job_spec_hash, idempotency_key, job_spec) SELECT uuidv7(), ${org}, ${project}, ${agent.id}, 'sre_connector_query', 'completed', 'x', 'h', 'h', ${project} || g, '{}' FROM generate_series(1, ${n}) g`;
      await client`INSERT INTO private_agent_heartbeats (id, organization_id, project_id, private_agent_id, status, agent_version, protocol_version) SELECT uuidv7(), ${org}, ${project}, ${agent.id}, 'online', '1', '1' FROM generate_series(1, ${n}) g`;
      await client`INSERT INTO mobile_alerts (id, user_id, project_id, kind, event, target_id, title, body, dedupe_key) SELECT uuidv7(), ${seeded.ownerId}, ${project}, 'incident', 'created', id, 't', 'b', id::text FROM sre_incidents WHERE project_id = ${project}`;
    }
    const tables = ["on_call_deliveries", "sre_evidence_items", "sre_investigation_runs", "sre_incidents", "private_agent_jobs", "private_agent_heartbeats", "mobile_alerts"];
    const left = async (project: string) => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await count(table, "project_id", project)])));
    const sibling = () => client`SELECT i.incident_number, i.triage_investigation_run_id IS NOT NULL AS triaged, e.incident_id IS NOT NULL AS evidence, t.evidence_item_id IS NOT NULL AS timeline
      FROM sre_incidents i JOIN sre_evidence_items e ON e.incident_id = i.id JOIN sre_incident_timeline_events t ON t.incident_id = i.id WHERE i.project_id = ${keep} ORDER BY 1`;
    const siblingBefore = { rows: await left(keep), links: await sibling() };
    await softDeleteProject({ projectId: gone, actorUserId: seeded.ownerId });
    await client`UPDATE projects SET purge_after = now() - interval '1 second' WHERE id = ${gone}`;

    // The database refuses the second batch of incidents.
    await client.unsafe(`CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF (SELECT count(*) FROM sre_incidents WHERE project_id = OLD.project_id) <= 700 THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$;
      CREATE TRIGGER refuse_delete BEFORE DELETE ON sre_incidents FOR EACH ROW EXECUTE FUNCTION refuse_delete()`);
    try {
      for (let i = 0; i < 60; i++) {
        const row = await deletionRow("project", gone);
        if (row.last_error) break;
        await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE id = ${row.id}`;
        await runDeletion(row.id);
      }
    } finally {
      await client.unsafe("DROP TRIGGER refuse_delete ON sre_incidents; DROP FUNCTION refuse_delete()");
    }
    expect((await deletionRow("project", gone)).last_error).toBeTruthy();
    const halfway = await left(gone);
    expect(halfway).toMatchObject({ sre_evidence_items: 0, sre_investigation_runs: 0, sre_incidents: 700, private_agent_jobs: 1200 });

    expect((await drive("project", gone)).state).toBe("completed");
    expect(await client`SELECT 1 FROM projects WHERE id = ${gone}`).toHaveLength(0);
    expect(await left(gone)).toEqual(Object.fromEntries(tables.map((table) => [table, 0])));
    expect({ rows: await left(keep), links: await sibling() }).toEqual(siblingBefore);
    // Counted in batches, so the last delete had nothing of these left to cascade to.
    expect(mockAudit.mock.calls.map(([event]) => event).find((event) => event.action === "project_purged").metadata.counts)
      .toMatchObject(Object.fromEntries(tables.map((table) => [table, 1200])));
  });

  it("restore is refused once the organization is pending deletion", async () => {
    const seeded = await seedOrg({ projects: 2 });
    await softDeleteProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId });
    await client`UPDATE organization SET deletion_requested_at = now(), deletion_purge_after = now() + interval '14 days' WHERE id = ${seeded.orgId}`;
    await expect(restoreProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId })).rejects.toMatchObject({ code: "ORG_PENDING_DELETION", status: 403 });
    expect((await client`SELECT status FROM projects WHERE id = ${seeded.projectIds[1]}`)[0].status).toBe("deleted");
  });

  it("restore after the window ends is refused", async () => {
    const seeded = await seedOrg({ projects: 2 });
    await softDeleteProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId });
    await client`UPDATE projects SET purge_after = now() - interval '1 second' WHERE id = ${seeded.projectIds[1]}`;
    await expect(restoreProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId })).rejects.toMatchObject({ code: "RESTORE_WINDOW_ENDED" });
  });

  it("two concurrent deletes leave one purge row; a deleted project does not delete twice", async () => {
    const seeded = await seedOrg({ projects: 2 });
    const [a, b] = await Promise.all([softDeleteProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId }), softDeleteProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId })]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await count("deletion_jobs", "target_id", seeded.projectIds[1])).toBe(1);
  });
});

describe("review fixes: races, retries and ordering", () => {
  const cloud = () => { process.env.SELF_HOSTED = "false"; process.env.POLAR_ACCESS_TOKEN = "test"; process.env.POLAR_WEBHOOK_SECRET = "test"; process.env.POLAR_SERVER = "sandbox"; };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("a cancel waits for the schedule removals in flight, so cleanup never removes what the cancel restores", async () => {
    const seeded = await seedOrg();
    await seedJob(seeded.orgId, seeded.projectId, 1);
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await client`UPDATE organization SET deletion_meta = '{}' WHERE id = ${seeded.orgId}`;
    mockUnscheduleJob.mockReset();
    let release: () => void = () => undefined;
    mockUnscheduleJob.mockImplementation(() => new Promise<boolean>((resolve) => { release = () => resolve(true); }));
    const quiesce = quiesceOrganization(seeded.orgId);
    while (mockUnscheduleJob.mock.calls.length === 0) await pause(20);
    let cancelled = false;
    const cancel = cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId }).then(() => { cancelled = true; });
    await pause(300);
    expect(cancelled).toBe(false); // blocked on the organization row lock held by the removal in flight
    release();
    await Promise.all([quiesce, cancel]);
    expect(cancelled).toBe(true);
    expect(mockUnscheduleJob).toHaveBeenCalledTimes(1); // nothing removed after the restore
  });

  it("a crash after the provider accepted the cancellation still reinstates when the deletion is cancelled", async () => {
    cloud();
    // The change reached the provider but its answer was lost: the write may have applied.
    mockPolarGet.mockResolvedValueOnce({ cancel_at_period_end: false, status: "active" }).mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    mockPolarUpdate.mockRejectedValueOnce(new Error("crash"));
    const seeded = await seedOrg({ subscription: "sub_r1" });
    const requested = await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(requested?.billing).toBe("retry");
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelAttempted).toBe(true); // intent saved before the provider call
    expect(await retryPendingBillingCancels()).toBe(1); // provider reports "already": ours, because the attempt was
    expect((await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).billing).toBe("reinstated");
    expect(mockPolarUpdate).toHaveBeenLastCalledWith("sub_r1", { cancel_at_period_end: false });
  });

  it("the billing retry also picks up an organization that only has a provider customer", async () => {
    cloud();
    const seeded = await seedOrg({ subscription: "sub_r2" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await client`UPDATE organization SET subscription_id = NULL, deletion_meta = '{}' WHERE id = ${seeded.orgId}`;
    expect(await retryPendingBillingCancels()).toBe(1);
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelSettled).toBe(true);
  });

  it("the purge checks usage after the projects are drained, not before", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_r3" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    const projectsAtFlush: number[] = [];
    mockFlush.mockImplementation(async () => { projectsAtFlush.push(await count("projects", "organization_id", seeded.orgId)); return { synced: 0, pending: 0 }; });
    await makeDue(seeded.orgId);
    expect((await drive("organization", seeded.orgId)).state).toBe("completed");
    expect(projectsAtFlush.at(-1)).toBe(0);
  });

  it("a partly failed notice is retried for the owners it missed only", async () => {
    mockEmailConfigured = true;
    const seeded = await seedOrg();
    const [second] = await mockDatabase.insert(schema.user).values({ name: "Second", email: `${randomUUID()}@example.test` }).returning();
    await mockDatabase.insert(schema.member).values({ organizationId: seeded.orgId, userId: second.id, role: "org_owner", createdAt: new Date() });
    mockSend.mockImplementationOnce(async (o: { recipients: string[] }) => ({ sentCount: 1, failedAddresses: [second.email], skippedAddresses: [] }));
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect((await orgRow(seeded.orgId)).deletion_meta.noticeRequested).toBeUndefined(); // released: not finished
    await sendDueReminders();
    const retry = mockSend.mock.calls.map((call) => (call[0] as { recipients: string[] }).recipients).find((_, index) => index === 1);
    expect(retry).toEqual([second.email]); // the owner who already got it is not mailed again
    expect((await orgRow(seeded.orgId)).deletion_meta.noticeRequested).toBeDefined();
  });

  it("the reminder sweep reaches organizations beyond the first page of rows that need nothing", async () => {
    mockEmailConfigured = true;
    await client`INSERT INTO organization (id, name, created_at, deletion_requested_at, deletion_purge_after, deletion_meta)
      SELECT uuidv7(), 'Done', now(), now(), now() + interval '6 days', '{"noticeRequested":"x","notice7d":"x","notice1d":"x"}'::jsonb FROM generate_series(1, 501)`;
    const seeded = await seedOrg();
    mockSend.mockImplementationOnce(async (o: { recipients: string[] }) => ({ sentCount: 0, failedAddresses: o.recipients, skippedAddresses: [] }));
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(await sendDueReminders()).toBe(1);
  });
});

describe("review fixes: project guards, restore quotas, reinstate retry", () => {
  const cloud = () => { process.env.SELF_HOSTED = "false"; process.env.POLAR_ACCESS_TOKEN = "test"; process.env.POLAR_WEBHOOK_SECRET = "test"; process.env.POLAR_SERVER = "sandbox"; };

  it("refuses to delete a project while its organization is pending deletion", async () => {
    const seeded = await seedOrg({ projects: 2 });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await expect(softDeleteProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId })).rejects.toMatchObject({ code: "ORG_PENDING_DELETION", status: 403 });
    expect((await client`SELECT status FROM projects WHERE id = ${seeded.projectIds[1]}`)[0].status).toBe("active");
  });

  it("a project purge also removes the report rows of playground k6 runs (entity type k6_test)", async () => {
    const seeded = await seedOrg({ projects: 2 });
    const projectId = seeded.projectIds[1];
    const [run] = await client`INSERT INTO runs (id, project_id, status, trigger) VALUES (uuidv7(), ${projectId}, 'passed', 'manual') RETURNING id`;
    await client`INSERT INTO reports (id, entity_type, entity_id, report_path, status, organization_id) VALUES (uuidv7(), 'k6_test', ${run.id}::text, ${`${run.id}/report`}, 'passed', ${seeded.orgId})`;
    await softDeleteProject({ projectId, actorUserId: seeded.ownerId });
    await client`UPDATE projects SET purge_after = now() - interval '1 second' WHERE id = ${projectId}`;
    await client`UPDATE deletion_jobs SET next_attempt_at = now() WHERE scope = 'project' AND target_id = ${projectId}`;
    expect((await drive("project", projectId)).state).toBe("completed");
    expect(await count("reports", "entity_id", run.id)).toBe(0);
  });

  it("a restore leaves monitors beyond the plan paused", async () => {
    cloud();
    const seeded = await seedOrg({ projects: 2 });
    const projectId = seeded.projectIds[1];
    await seedMonitor(seeded.orgId, projectId, 0);
    await seedMonitor(seeded.orgId, projectId, 0);
    await softDeleteProject({ projectId, actorUserId: seeded.ownerId });
    mockPlan.mockResolvedValue({ maxMonitors: 1, maxStatusPages: 1000 });
    await restoreProject({ projectId, actorUserId: seeded.ownerId });
    const rows = await client`SELECT status FROM monitors WHERE project_id = ${projectId}`;
    expect(rows.filter((r) => r.status !== "paused")).toHaveLength(1);
  });

  it("a reinstate that fails after a concurrent cancel is retried by the sweep", async () => {
    cloud();
    mockPolarGet.mockResolvedValueOnce({ cancel_at_period_end: false, status: "active" }).mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_r9" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    mockPolarUpdate.mockRejectedValueOnce(new Error("polar down"));
    const outcome = await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect(outcome.billing).toBe("failed");
    expect((await orgRow(seeded.orgId)).deletion_meta.billingReinstatePending).toBe(true);
    mockPolarUpdate.mockClear();
    await retryPendingBillingCancels();
    expect(mockPolarUpdate).toHaveBeenLastCalledWith("sub_r9", { cancel_at_period_end: false });
    expect((await orgRow(seeded.orgId)).deletion_meta.billingReinstatePending).toBeUndefined();
  });

  it("a notice claimed by a pod that died before sending expires and is sent by the sweep", async () => {
    mockEmailConfigured = true;
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    mockSend.mockClear();
    // A claim with no delivery recorded: fresh (a send may be in flight) is left alone, a stale one is retried.
    await client`UPDATE organization SET deletion_meta = jsonb_build_object('noticeRequested', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) WHERE id = ${seeded.orgId}`;
    await sendDueReminders();
    expect(mockSend).not.toHaveBeenCalled();
    await client`UPDATE organization SET deletion_meta = jsonb_build_object('noticeRequested', to_char((now() - interval '20 minutes') at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) WHERE id = ${seeded.orgId}`;
    await sendDueReminders();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((await orgRow(seeded.orgId)).deletion_meta.noticeRequestedSent).toBe(true);
  });

  it("a live claim by another caller is not mistaken for an earlier attempt, and an expired one is", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: true, status: "active" }); // the owner had already cancelled
    const seeded = await seedOrg({ subscription: "sub_r10" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    // The request's own settle saw "already" with no earlier attempt: the owner's cancellation, not ours.
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelRequested).toBeUndefined();
    await client`UPDATE organization SET deletion_meta = jsonb_build_object('billingCancelAttempted', true, 'billingCancelClaimAt', clock_timestamp()::text) WHERE id = ${seeded.orgId}`;
    const { settleBillingOnRequest } = await import("./organization");
    expect(await settleBillingOnRequest(seeded.orgId)).toBe("retry"); // another live caller holds the claim
    await client`UPDATE organization SET deletion_meta = jsonb_build_object('billingCancelAttempted', true, 'billingCancelClaimAt', (clock_timestamp() - interval '10 minutes')::text) WHERE id = ${seeded.orgId}`;
    expect(await settleBillingOnRequest(seeded.orgId)).toBe("already");
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelRequested).toBe(true); // a crashed earlier attempt of ours
  });
  it("a reinstate that never succeeded carries over to a new request, so cancelling that one turns renewal back on", async () => {
    cloud();
    mockPolarGet.mockResolvedValueOnce({ cancel_at_period_end: false, status: "active" }).mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_r11" });
    const guard = { ownerUserId: seeded.ownerId };
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard });
    mockPolarUpdate.mockRejectedValueOnce(new Error("polar down"));
    expect((await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).billing).toBe("failed");
    // Re-requested before the sweep ran: the provider now says "already", and that cancellation is still ours.
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard });
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelRequested).toBe(true);
    mockPolarUpdate.mockClear();
    expect((await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId })).billing).toBe("reinstated");
    expect(mockPolarUpdate).toHaveBeenLastCalledWith("sub_r11", { cancel_at_period_end: false });
  });

  it("a settle that read an older deletion request cannot claim the newer one", async () => {
    cloud();
    mockPolarGet.mockResolvedValue({ cancel_at_period_end: true, status: "active" });
    const seeded = await seedOrg({ subscription: "sub_r12" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    await client`UPDATE organization SET deletion_meta = '{}'::jsonb WHERE id = ${seeded.orgId}`;
    mockPolarGet.mockClear();
    const { settleBillingOnRequest } = await import("./organization");
    let settle: Promise<string> | undefined;
    // Hold the row so the settle reads the current request, then blocks on its claim; meanwhile a new request replaces it.
    await client.begin(async (tx) => {
      await tx`SELECT id FROM organization WHERE id = ${seeded.orgId} FOR UPDATE`;
      settle = settleBillingOnRequest(seeded.orgId);
      for (let i = 0; i < 100; i++) {
        const [waiting] = await client`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (waiting.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tx`UPDATE organization SET deletion_requested_at = clock_timestamp(), deletion_meta = '{}'::jsonb WHERE id = ${seeded.orgId}`;
    });
    expect(await settle).toBe("retry");
    expect(mockPolarGet).not.toHaveBeenCalled();
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelAttempted).toBeUndefined();
  });

  it("an audit failure after the state change does not fail the request or the cancel", async () => {
    const seeded = await seedOrg();
    const jobId = await seedJob(seeded.orgId, seeded.projectId, 0);
    await client`UPDATE jobs SET cron_schedule = '0 * * * *' WHERE id = ${jobId}`;
    mockAudit.mockRejectedValue(new Error("audit store down"));
    const requested = await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect(requested?.status).toBe("requested");
    expect((await orgRow(seeded.orgId)).deletion_meta.quiesced).toBe(true);
    const { scheduleJob } = jest.requireMock("@/lib/job-scheduler") as { scheduleJob: jest.Mock };
    scheduleJob.mockClear();
    await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect(scheduleJob).toHaveBeenCalledWith(expect.objectContaining({ jobId }));
  });

  it("the deletion state reports the pending window and no error text", async () => {
    const seeded = await seedOrg();
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId }, graceDays: 3 });
    await client`UPDATE deletion_jobs SET last_error = 'secret driver detail' WHERE target_id = ${seeded.orgId}`;
    const { getOrganizationDeletionState } = await import("./organization");
    const state = await getOrganizationDeletionState(seeded.orgId);
    expect(state?.graceDays).toBe(3);
    expect(JSON.stringify(state)).not.toContain("secret driver detail");
    expect(state).not.toHaveProperty("requestedByUserId");
  });
  it("a provider failure before any change never makes the owner's own cancellation count as ours", async () => {
    cloud();
    mockPolarGet.mockRejectedValueOnce(new Error("polar down")).mockResolvedValue({ cancel_at_period_end: true, status: "active" }); // the owner had turned renewal off
    const seeded = await seedOrg({ subscription: "sub_r13" });
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelAttempted).toBeUndefined();
    await retryPendingBillingCancels(); // now sees "already": the owner's, not ours
    expect((await orgRow(seeded.orgId)).deletion_meta.billingCancelRequested).toBeUndefined();
    await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    expect(mockPolarUpdate).not.toHaveBeenCalled();
  });
  it("emails owners when a deletion is cancelled, and owners and admins when a project is deleted", async () => {
    const sent = async () => { for (let i = 0; i < 100 && mockSend.mock.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20)); };
    mockEmailConfigured = true;
    const seeded = await seedOrg({ projects: 2 });
    const [admin] = await mockDatabase.insert(schema.user).values({ name: "Admin", email: `${randomUUID()}@example.test` }).returning();
    await mockDatabase.insert(schema.member).values({ organizationId: seeded.orgId, userId: admin.id, role: "org_admin", createdAt: new Date() });
    const [owner] = await client`SELECT u.email FROM "user" u WHERE u.id = ${seeded.ownerId}`;
    await requestOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId, guard: { ownerUserId: seeded.ownerId } });
    mockSend.mockClear();
    await cancelOrganizationDeletion({ organizationId: seeded.orgId, actorUserId: seeded.ownerId });
    await sent(); // sent after the response, not awaited by the cancel
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ subject: "s-cancelled", recipients: [owner.email] }));
    mockSend.mockClear();
    await softDeleteProject({ projectId: seeded.projectIds[1], actorUserId: seeded.ownerId });
    await sent();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toMatchObject({ subject: "s-projectDeleted" });
    expect([...mockSend.mock.calls[0][0].recipients].sort()).toEqual([owner.email, admin.email].sort());
  });
});

