import { and, eq, sql } from "drizzle-orm";
import { Queue, Worker } from "bullmq";

import { notificationProviders, sreIncidents, sreIncidentTimelineEvents } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { getRedisConnection, queueLogger } from "@/lib/queue";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { incidentHeldForMaintenance } from "@/lib/sre/incident-maintenance";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { isPagingWebhook } from "@/lib/sre/notification-policy";
import { sweepSreIncidents } from "@/sre/lib/incident-sweep";
import { db } from "@/utils/db";
import { checkedTick } from "@/lib/sentry-lazy";
import { watchConsumer } from "@/lib/consumer-watchdog";

const QUEUE_NAME = "sre-incident-renotify";
const TICK_MS = 60_000;
// A policy switched on late must not wake incidents from long ago.
const MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * A claim holds its incident this long (in `*_retry_at`) and the page counts as sent only after the send, so a replica
 * that dies in between leaves the claim to run out and the page goes out again. Incidents are claimed one at a time:
 * this only has to outlast one send.
 */
const LEASE_MS = 5 * 60_000;
/** Sends per tick, for reminders and (separately) for escalations, so a late-enabled policy on a busy project cannot
 * burst. Held or capped claims do not count. */
const MAX_PER_TICK = 50;
/** Hard bound on claims per tick, including ones given straight back (maintenance, org cap). */
const MAX_CLAIMS_PER_TICK = 500;

/** Incidents found held for maintenance are skipped by this process's claims for a few minutes, so a large held
 * backlog cannot fill every tick's claim budget for the length of the window. Per process; a recheck after the TTL. */
const HELD_TTL_MS = 5 * 60_000;
const HELD_MAX = 2_000;
const heldUntil = new Map<string, number>();

function rememberHeld(id: string, now: Date) {
  if (heldUntil.size >= HELD_MAX) heldUntil.delete(heldUntil.keys().next().value as string);
  heldUntil.set(id, now.getTime() + HELD_TTL_MS);
}

function recentlyHeld(now: Date) {
  const ids: string[] = [];
  for (const [id, until] of heldUntil) {
    if (until <= now.getTime()) heldUntil.delete(id);
    else ids.push(id);
  }
  return ids;
}

/** Test hook: forget remembered holds. */
export function resetHeldIncidentsForTest() {
  heldUntil.clear();
}

/** Reminders per organization per hour; a flapping monitor restarts the schedule on each reopen. Escalations have no
 * such limit: holding one back would leave an incident nobody has seen. */
export const ORG_SENDS_PER_HOUR = 30;

/** A send that fails is retried after 2, 4, 8 and 16 minutes; after this many failures it is given up (noted on the
 * timeline), so a dead channel is not hit every minute for two days. */
export const MAX_SEND_FAILURES = 5;
const retryDelayMs = (failures: number) => 2 ** failures * 60_000;

const orgCapKey = (organizationId: string, now: Date) => `supercheck:sre:renotify:org:${organizationId}:${Math.floor(now.getTime() / 3_600_000)}`;

/** True while the org has sent fewer reminders than the hourly cap. Only delivered sends count, so a channel that
 * keeps failing cannot use up the org's budget. Fails open without Redis (like the send dedupe). */
export async function allowOrgIncidentSend(organizationId: string, now = new Date()): Promise<boolean> {
  try {
    const redis = await getRedisConnection();
    // Bounded, so a Redis outage (the client queues commands) cannot stall the tick.
    return Number((await withRedisDeadline(redis, () => redis.get(orgCapKey(organizationId, now)))) ?? 0) < ORG_SENDS_PER_HOUR;
  } catch (error) {
    queueLogger.warn({ err: error }, "Incident reminder rate limit unavailable; sending anyway");
    return true;
  }
}

/** Counts one delivered reminder against the org's hourly cap. */
export async function recordOrgIncidentSend(organizationId: string, now = new Date()): Promise<void> {
  try {
    const redis = await getRedisConnection();
    const key = orgCapKey(organizationId, now);
    if ((await withRedisDeadline(redis, () => redis.incr(key))) === 1) await withRedisDeadline(redis, () => redis.expire(key, 7200));
  } catch {
    // Fails open, like the check.
  }
}

type SendKind = "reminder" | "escalation";
type Claim = { kind: SendKind; id: string; organizationId: string; projectId: string; failures: number; lease: Date };
type ClaimedReminder = Claim & { n: number; of: number };
type ClaimedEscalation = Claim & { channelId: string | null; userId: string | null };

const skipSql = (column: string, ids: string[]) =>
  ids.length ? sql`AND ${sql.raw(column)} NOT IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;

/** Claims are atomic (FOR UPDATE SKIP LOCKED plus the lease), so ticks and replicas never send the same page at once. */
async function claimOne(kind: SendKind, query: ReturnType<typeof sql>, lease: Date) {
  const [row] = (await db.execute(query)) as unknown as Record<string, unknown>[];
  if (!row) return undefined;
  const claim: Claim = { kind, id: String(row.id), organizationId: String(row.organization_id), projectId: String(row.project_id), failures: Number(row.failures ?? 0), lease };
  return { row, claim };
}

/**
 * Claims the oldest due reminder. First reminder: N minutes after opening (`renotified_at IS NULL`, which also skips
 * incidents an older replica already claimed). Later ones: every M minutes while fewer than K were sent. Rows written
 * by older app replicas during a rollout (a reopen that only cleared renotified_at, or a reminder that set
 * renotified_at without a count) are read as "first reminder due" and "one sent", so neither loses its reminders.
 */
async function claimReminder(now: Date, lease: Date, skip: string[], skipOrgs: string[]): Promise<ClaimedReminder | undefined> {
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const claimed = await claimOne("reminder", sql`
    UPDATE sre_incidents i
    SET renotify_retry_at = ${lease.toISOString()}::timestamptz
    FROM (
      SELECT i2.id, i2.renotify_failures AS failures,
        CASE WHEN i2.renotified_at IS NULL THEN 1 ELSE greatest(i2.renotify_count, 1) + 1 END AS n,
        CASE WHEN p.renotify_repeat_minutes IS NULL THEN 1 ELSE p.renotify_max END AS max
      FROM sre_incidents i2
      JOIN notification_policies p ON p.project_id = i2.project_id
      WHERE i2.status <> 'resolved' AND i2.acknowledged_at IS NULL AND i2.renotify_stopped_at IS NULL
        AND ${notInPendingOrganization(sql`i2.organization_id`)}
        AND p.renotify_unacked_minutes IS NOT NULL
        AND (i2.renotify_retry_at IS NULL OR i2.renotify_retry_at <= ${nowTs})
        AND coalesce(i2.reopened_at, i2.created_at) >= ${nowTs} - make_interval(secs => ${MAX_AGE_MS / 1000})
        AND (
          (i2.renotified_at IS NULL
            AND coalesce(i2.reopened_at, i2.created_at) <= ${nowTs} - make_interval(mins => p.renotify_unacked_minutes))
          OR (i2.renotified_at IS NOT NULL AND greatest(i2.renotify_count, 1) < p.renotify_max AND p.renotify_repeat_minutes IS NOT NULL
            AND i2.renotified_at <= ${nowTs} - make_interval(mins => p.renotify_repeat_minutes))
        )
        ${skipSql("i2.id", skip)}
        ${skipSql("i2.organization_id", skipOrgs)}
      ORDER BY coalesce(i2.reopened_at, i2.created_at)
      LIMIT 1
      FOR UPDATE OF i2 SKIP LOCKED
    ) due
    WHERE i.id = due.id
    RETURNING i.id, i.organization_id, i.project_id, due.n, due.max, due.failures
  `, lease);
  return claimed && { ...claimed.claim, n: Number(claimed.row.n), of: Number(claimed.row.max) };
}

/** Claims one incident unacknowledged E minutes after opening. Organizations take turns (`served`: most recent last),
 * so a mass outage in one does not delay the others; oldest first within each. */
async function claimEscalation(now: Date, lease: Date, skip: string[], served: string[]): Promise<ClaimedEscalation | undefined> {
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const claimed = await claimOne("escalation", sql`
    UPDATE sre_incidents i
    SET escalate_retry_at = ${lease.toISOString()}::timestamptz
    FROM (
      SELECT i2.id, p.escalate_channel_id, p.escalate_user_id, i2.escalate_failures AS failures
      FROM sre_incidents i2
      JOIN notification_policies p ON p.project_id = i2.project_id
      WHERE i2.status <> 'resolved' AND i2.acknowledged_at IS NULL AND i2.renotify_stopped_at IS NULL
        AND i2.escalated_at IS NULL
        AND ${notInPendingOrganization(sql`i2.organization_id`)}
        AND p.escalate_after_minutes IS NOT NULL
        AND (i2.escalate_retry_at IS NULL OR i2.escalate_retry_at <= ${nowTs})
        AND coalesce(i2.reopened_at, i2.created_at) >= ${nowTs} - make_interval(secs => ${MAX_AGE_MS / 1000})
        AND coalesce(i2.reopened_at, i2.created_at) <= ${nowTs} - make_interval(mins => p.escalate_after_minutes)
        ${skipSql("i2.id", skip)}
      ORDER BY array_position(ARRAY[${sql.join(served.map((id) => sql`${id}`), sql`, `)}]::uuid[], i2.organization_id) NULLS FIRST,
        coalesce(i2.reopened_at, i2.created_at)
      LIMIT 1
      FOR UPDATE OF i2 SKIP LOCKED
    ) due
    WHERE i.id = due.id
    RETURNING i.id, i.organization_id, i.project_id, due.escalate_channel_id, due.escalate_user_id, due.failures
  `, lease);
  return (
    claimed && {
      ...claimed.claim,
      channelId: claimed.row.escalate_channel_id ? String(claimed.row.escalate_channel_id) : null,
      userId: claimed.row.escalate_user_id ? String(claimed.row.escalate_user_id) : null,
    }
  );
}

type Outcome = { sent?: Partial<typeof sreIncidents.$inferInsert>; failures?: number; retryAt?: Date };

/**
 * Ends a claim: `sent` marks the page used, `retryAt` schedules the next try, neither gives it back. Returns false when
 * the claim was lost (a reopen started a new period, or it ran out), whose state must be left alone. A failed write is
 * logged and the claim runs out: better the same page twice than none.
 */
async function endClaim(claim: Claim, { sent, failures, retryAt }: Outcome): Promise<boolean> {
  const [retryColumn, failureKey, retryKey] =
    claim.kind === "reminder"
      ? ([sreIncidents.renotifyRetryAt, "renotifyFailures", "renotifyRetryAt"] as const)
      : ([sreIncidents.escalateRetryAt, "escalateFailures", "escalateRetryAt"] as const);
  try {
    const rows = await db
      .update(sreIncidents)
      .set({ ...sent, ...(failures === undefined ? {} : { [failureKey]: failures }), [retryKey]: retryAt ?? null })
      .where(and(eq(sreIncidents.id, claim.id), eq(retryColumn, claim.lease)))
      .returning({ id: sreIncidents.id });
    return rows.length > 0;
  } catch (error) {
    queueLogger.error({ err: error, incidentId: claim.id }, "Incident page outcome could not be saved; it may be sent again");
    return false;
  }
}

/** The escalation target still exists and may receive it: an enabled, non-paging channel of the project, or a member who can act. */
async function escalationTargetUsable(incident: ClaimedEscalation): Promise<boolean> {
  if (incident.channelId) {
    const [channel] = await db
      .select({ type: notificationProviders.type, config: notificationProviders.config, projectId: notificationProviders.projectId })
      .from(notificationProviders)
      .where(
        and(
          eq(notificationProviders.id, incident.channelId),
          eq(notificationProviders.isEnabled, true),
          eq(notificationProviders.organizationId, incident.organizationId),
          eq(notificationProviders.projectId, incident.projectId),
        ),
      )
      .limit(1);
    if (!channel) return false;
    try {
      return !isPagingWebhook(channel.type, decryptNotificationProviderConfig(channel.config, channel.projectId ?? undefined) as Record<string, unknown>);
    } catch {
      return false;
    }
  }
  if (incident.userId) {
    // Lazy import: incident-lifecycle imports the notifier.
    const { isAssignableUser } = await import("./incident-lifecycle");
    return isAssignableUser(incident.organizationId, incident.projectId, incident.userId);
  }
  return false;
}

async function noteOnTimeline(incidentId: string, eventData: Record<string, unknown>) {
  await db
    .insert(sreIncidentTimelineEvents)
    .values({ incidentId, eventType: "notification", actorType: "system", eventData })
    .catch((error: unknown) => queueLogger.error({ err: error, incidentId }, "Incident notification timeline write failed"));
}

/**
 * Sends the one escalation step and due reminders (first after N minutes, then every M minutes, at most K) to incidents
 * still unacknowledged. Escalations go first and are never rate limited. A page held by maintenance or by the reminder
 * cap gives its claim back without using anything up. A failed send is retried with backoff and given up after
 * MAX_SEND_FAILURES (noted on the timeline). Only real send attempts count toward the per-tick budget, and an org over
 * its reminder cap is skipped for the rest of the tick, so one busy or held org cannot starve the others. Needs only
 * Postgres. Returns the number of send attempts; `stats.failed` counts those that failed everywhere.
 */
export async function renotifyUnacknowledgedIncidents(now = new Date(), stats?: { failed: number }) {
  const startedAt = Date.now();
  // From the moment of the claim, not the start of the tick: slow sends can make a tick last longer than a lease.
  const lease = () => new Date(now.getTime() + (Date.now() - startedAt) + LEASE_MS);
  const skip = recentlyHeld(now);
  /** Not sent and not used up: this tick leaves it alone, a later one takes it again. */
  const giveBack = async (claim: Claim) => {
    skip.push(claim.id);
    await endClaim(claim, {});
  };
  const heldForMaintenance = async (claim: Claim) => {
    if (!(await incidentHeldForMaintenance(claim.id, now).catch(() => false))) return false;
    rememberHeld(claim.id, now);
    return true;
  };
  /** Sends a claimed page and records the outcome. Returns true when something went out. */
  const send = async (claim: Claim, sent: NonNullable<Outcome["sent"]>, message: Pick<Parameters<typeof notifyIncidentEvent>[0], "event" | "targets" | "reminder">, note: Record<string, unknown>) => {
    let delivered = false;
    const report: { skipped?: boolean } = {};
    try {
      delivered = await notifyIncidentEvent({
        organizationId: claim.organizationId,
        projectId: claim.projectId,
        incidentId: claim.id,
        ...message,
        // Per attempt: with a key per page, the retry after a crash would be dropped as already announced.
        dedupeDiscriminator: `${claim.kind === "reminder" ? "renotify" : "escalate"}:${now.getTime()}`,
        report,
      });
    } catch (error) {
      queueLogger.error({ err: error, incidentId: claim.id }, `Incident ${claim.kind} send failed`);
    }
    if (delivered !== false) {
      await endClaim(claim, { sent, failures: 0 });
      // Suppressed on purpose (acknowledged or stopped meanwhile): nothing went out.
      return !report.skipped;
    }
    if (stats) stats.failed++;
    const failures = claim.failures + 1;
    if (failures < MAX_SEND_FAILURES) await endClaim(claim, { failures, retryAt: new Date(now.getTime() + retryDelayMs(failures)) });
    // Given up: the page stays used (a later reminder follows the schedule), and the timeline says it never got through.
    else if (await endClaim(claim, { sent, failures: 0 })) await noteOnTimeline(claim.id, { kind: claim.kind, ...note, reached: 0, failed: true, attempts: failures, channels: [], emailed: 0 });
    return false;
  };

  // Escalations first: the one step that brings in someone new must never wait behind reminders.
  let escalationSends = 0;
  const served: string[] = [];
  for (let claims = 0; escalationSends < MAX_PER_TICK && claims < MAX_CLAIMS_PER_TICK; claims++) {
    const claim = await claimEscalation(now, lease(), skip, served);
    if (!claim) break;
    if (await heldForMaintenance(claim)) {
      await giveBack(claim);
      continue;
    }
    let usable: boolean;
    try {
      usable = await escalationTargetUsable(claim);
    } catch (error) {
      queueLogger.error({ err: error, incidentId: claim.id }, "Incident escalation target lookup failed");
      await giveBack(claim);
      continue;
    }
    const sent = { escalatedAt: now };
    if (!usable) {
      // Terminal: the target was removed. Marked as sent so it neither loops nor passes silently.
      if (await endClaim(claim, { sent })) await noteOnTimeline(claim.id, { kind: "escalation", reached: 0, channels: [], emailed: 0 });
      continue;
    }
    escalationSends++;
    if (served.includes(claim.organizationId)) served.splice(served.indexOf(claim.organizationId), 1);
    served.push(claim.organizationId);
    await send(claim, sent, { event: "escalated", targets: claim.channelId ? { providerIds: [claim.channelId] } : { userIds: [claim.userId as string] } }, {});
  }

  let reminderSends = 0;
  const cappedOrgs: string[] = [];
  for (let claims = 0; reminderSends < MAX_PER_TICK && claims < MAX_CLAIMS_PER_TICK; claims++) {
    const claim = await claimReminder(now, lease(), skip, cappedOrgs);
    if (!claim) break;
    // Maintenance windows extend incidentHeldForMaintenance: a held send gives its claim back, so paging resumes after.
    if (await heldForMaintenance(claim)) {
      await giveBack(claim);
      continue;
    }
    if (!(await allowOrgIncidentSend(claim.organizationId, now))) {
      cappedOrgs.push(claim.organizationId);
      await giveBack(claim);
      continue;
    }
    reminderSends++;
    const reminder = { n: claim.n, of: claim.of };
    if (await send(claim, { renotifiedAt: now, renotifyCount: claim.n }, { event: "unacknowledged", reminder }, reminder)) await recordOrgIncidentSend(claim.organizationId, now);
  }
  return reminderSends + escalationSends;
}

let reminderTimer: ReturnType<typeof setInterval> | undefined;
let reminderTick: { startedAt: number; done: Promise<unknown> } | undefined;

/**
 * Runs reminders and escalation every 60 s in every replica (claims keep them apart). A plain timer and not a queue
 * job, so open incidents still escalate while Redis is down. Call it before anything at boot that waits for Redis.
 */
export function startIncidentReminders() {
  if (reminderTimer) return;
  reminderTimer = setInterval(() => {
    // A tick stuck on one send must not stop paging in this replica for good.
    if (reminderTick && Date.now() - reminderTick.startedAt < LEASE_MS) return;
    const stats = { failed: 0 };
    const tick = {
      startedAt: Date.now(),
      // Every send failing is a failed tick (each is retried).
      done: checkedTick("incident-renotify", { type: "interval", value: 1, unit: "minute" }, () => renotifyUnacknowledgedIncidents(new Date(), stats), (total) => (total > 0 && stats.failed === total ? "error" : true))
        .catch((error) => queueLogger.error({ err: error }, "Incident reminder tick failed"))
        .finally(() => {
          if (reminderTick === tick) reminderTick = undefined;
        }),
    };
    reminderTick = tick;
  }, TICK_MS);
  reminderTimer.unref?.();
}

/** Read by worker/src/monitor/heartbeat/heartbeat-sweep.service.ts. */
export const HEARTBEAT_INGEST_KEY = "supercheck:heartbeat:ingest";
const HEARTBEAT_INGEST_TTL_SECONDS = 150;
const HEARTBEAT_INGEST_EVERY_MS = 30_000;
let ingestTimer: ReturnType<typeof setInterval> | undefined;

let worker: Worker | undefined;
let queue: Queue | undefined;

/**
 * Heartbeat ingest guard: proves the app (and so the public ping route) is alive; the worker sweep skips miss
 * detection while the key is missing (spec 4.4). Its own timer, so a slow or stuck reminder job cannot stop it.
 */
function startHeartbeatIngestStamp(redis: Awaited<ReturnType<typeof getRedisConnection>>) {
  if (ingestTimer) return;
  const stamp = () =>
    redis
      .set(HEARTBEAT_INGEST_KEY, String(Date.now()), "EX", HEARTBEAT_INGEST_TTL_SECONDS)
      .catch((error) => queueLogger.warn({ err: error }, "Heartbeat ingest stamp failed"));
  void stamp();
  ingestTimer = setInterval(stamp, HEARTBEAT_INGEST_EVERY_MS);
  ingestTimer.unref?.();
}

export async function initializeIncidentRenotifyScheduler() {
  if (worker) return;
  const redis = await getRedisConnection();
  startHeartbeatIngestStamp(redis);
  queue = new Queue(QUEUE_NAME, { connection: redis });
  queue.on("error", (error) => queueLogger.error({ err: error }, "Incident re-notify queue error"));
  worker = new Worker(
    QUEUE_NAME,
    // Lost recovery signals and detached triage runs. Reminders and escalation have their own timer (startIncidentReminders).
    () => sweepSreIncidents().catch((error) => queueLogger.error({ err: error }, "Incident sweep failed")),
    { connection: redis.duplicate(), concurrency: 1, lockDuration: 120_000, metrics: { maxDataPoints: 60 } },
  );
  watchConsumer(worker);
  worker.on("error", (error) => queueLogger.error({ err: error }, "Incident re-notify worker error"));
  await queue.upsertJobScheduler(
    "incident-renotify",
    { every: TICK_MS },
    { name: "tick", data: {}, opts: { removeOnComplete: true, removeOnFail: 100 } },
  );
}

export function getIncidentRenotifyQueue() {
  return queue;
}

export async function shutdownIncidentRenotifyScheduler() {
  const w = worker;
  const q = queue;
  if (ingestTimer) clearInterval(ingestTimer);
  ingestTimer = undefined;
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = undefined;
  worker = undefined;
  queue = undefined;
  await Promise.allSettled([w?.close(), q?.close(), reminderTick?.done]);
}
