import { and, eq, isNull, lt, or, sql, type SQL } from "drizzle-orm";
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
import { checkedTick, reportProblem } from "@/lib/sentry-lazy";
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
/** Sends per tick and replica, for reminders and (separately) for escalations. Held or capped claims do not count.
 * Escalations have no other limit: a policy switched on late sends one for each open incident of the last two days. */
const MAX_PER_TICK = 50;
/** Hard bound on claims per tick (per kind), including ones given straight back (maintenance, org cap). */
const MAX_CLAIMS_PER_TICK = 500;

/** Incidents found held (maintenance, or every check switched off) are skipped by this process's claims for a few
 * minutes, so a large held backlog cannot fill every tick's claim budget. Per process; a recheck after the TTL. */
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

/** Test hook: forget remembered holds and local sends. */
export function resetHeldIncidentsForTest() {
  heldUntil.clear();
  localSends.clear();
  latestHour = 0;
}

/** Reminders per organization per hour; a flapping monitor restarts the schedule on each reopen. Escalations have no
 * such limit: holding one back would leave an incident nobody has seen. */
export const ORG_SENDS_PER_HOUR = 30;

/** A send that fails is retried after 2, 4, 8 and 16 minutes; after this many attempts it is given up (noted on the
 * timeline), so a dead channel is not hit every minute for two days. The claim counts the attempt, so one that never
 * finished counts too. */
export const MAX_SEND_FAILURES = 5;
const retryDelayMs = (failures: number) => 2 ** failures * 60_000;

const sendHour = (now: Date) => Math.floor(now.getTime() / 3_600_000);
const orgCapKey = (organizationId: string, now: Date) => `supercheck:sre:renotify:org:${organizationId}:${sendHour(now)}`;

/** On read failure count all local sends. On recovery add only writes Redis missed. */
const localSends = new Map<string, { total: number; missed: number }>();
let latestHour = 0;

/** True while the org has sent fewer reminders than the hourly cap. Only delivered sends count, so a channel that
 * keeps failing cannot use up the org's budget. Without Redis each
 * replica counts for itself. */
export async function allowOrgIncidentSend(organizationId: string, now = new Date()): Promise<boolean> {
  const key = orgCapKey(organizationId, now);
  const local = localSends.get(key);
  if (local && local.total >= ORG_SENDS_PER_HOUR) return false;
  try {
    const redis = await getRedisConnection();
    // Bounded, so a Redis outage (the client queues commands) cannot stall the tick.
    return Number((await withRedisDeadline(redis, () => redis.get(key))) ?? 0) + (local?.missed ?? 0) < ORG_SENDS_PER_HOUR;
  } catch (error) {
    queueLogger.warn({ err: error }, "Incident reminder rate limit unavailable; counting in this process");
    return true;
  }
}

/** Counts one delivered reminder against the org's hourly cap. */
export async function recordOrgIncidentSend(organizationId: string, now = new Date()): Promise<void> {
  const key = orgCapKey(organizationId, now);
  const hour = sendHour(now);
  if (hour > latestHour) {
    latestHour = hour;
    localSends.clear();
  }
  const local = localSends.get(key) ?? { total: 0, missed: 0 };
  local.total++;
  localSends.set(key, local);
  let counted = false;
  try {
    const redis = await getRedisConnection();
    const count = await withRedisDeadline(redis, () => redis.incr(key));
    counted = true;
    if (count === 1) await withRedisDeadline(redis, () => redis.expire(key, 7200));
  } catch {
    if (!counted) local.missed++;
  }
}

type SendKind = "reminder" | "escalation";
/** `attempt` counts from 1. `period` is the reopen that started this open period, as text: a Date would drop microseconds. */
type Claim = { kind: SendKind; id: string; organizationId: string; projectId: string; attempt: number; period: string | null; at: Date; lease: Date };
type ClaimedReminder = Claim & { n: number; of: number };
type ClaimedEscalation = Claim & { channelId: string | null; userId: string | null };

/** A deleted project can be restored for a while, so its incidents and policy are still there. */
const notInDeletedProject = sql`NOT EXISTS (SELECT 1 FROM projects dp WHERE dp.id = i2.project_id AND dp.status = 'deleted')`;

const skipSql = (column: string, ids: string[]) =>
  ids.length ? sql`AND ${sql.raw(column)} NOT IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;

/** On-call takes over while it is paging. A run that stopped moving for 5 minutes no longer counts, so its trouble never silences these. */
const notBeingPaged = sql.raw(`NOT EXISTS (SELECT 1 FROM on_call_runs ocr WHERE ocr.incident_id = i2.id AND ocr.status = 'paging' AND ocr.next_step_at > now() - interval '5 minutes')`);

/** On-call already went through its steps and emails the admins, in this open period: the project's one escalation step would only repeat that. */
const notEscalatedByOnCall = sql.raw(`NOT EXISTS (SELECT 1 FROM on_call_runs ocr JOIN on_call_deliveries ocd ON ocd.run_id = ocr.id AND ocd.kind = 'fallback' AND ocd.status IN ('pending', 'sent')
  WHERE ocr.incident_id = i2.id AND ocr.opened_at = coalesce(i2.reopened_at, i2.created_at))`);

/**
 * Claims are atomic (FOR UPDATE SKIP LOCKED plus the lease), so ticks and replicas never send the same page at once.
 * `due` must stay a CTE: as a subquery in FROM the planner may run it once per incident, and each run claims another one.
 */
async function claimOne(kind: SendKind, at: Date, due: SQL) {
  const lease = new Date(at.getTime() + LEASE_MS);
  const [retryAt, failures] = kind === "reminder" ? [sql.raw("renotify_retry_at"), sql.raw("renotify_failures")] : [sql.raw("escalate_retry_at"), sql.raw("escalate_failures")];
  const [row] = (await db.execute(sql`
    WITH due AS MATERIALIZED (${due} LIMIT 1 FOR UPDATE OF i2 SKIP LOCKED)
    UPDATE sre_incidents i
    SET ${retryAt} = ${lease.toISOString()}::timestamptz, ${failures} = i.${failures} + 1
    FROM due
    WHERE i.id = due.id
    RETURNING i.organization_id, i.project_id, i.${failures} AS attempt, i.reopened_at::text AS period, due.*
  `)) as unknown as Record<string, unknown>[];
  if (!row) return undefined;
  const claim: Claim = {
    kind,
    id: String(row.id),
    organizationId: String(row.organization_id),
    projectId: String(row.project_id),
    attempt: Number(row.attempt),
    period: row.period === null ? null : String(row.period),
    at,
    lease,
  };
  return { row, claim };
}

/**
 * Claims the oldest due reminder. First reminder: N minutes after opening (`renotified_at IS NULL`, which also skips
 * incidents an older replica already claimed). Later ones: every M minutes while fewer than K were sent. Rows written
 * by older app replicas during a rollout (a reopen that only cleared renotified_at, or a reminder that set
 * renotified_at without a count) are read as "first reminder due" and "one sent", so neither loses its reminders.
 */
async function claimReminder(at: Date, skip: string[], skipOrgs: string[]): Promise<ClaimedReminder | undefined> {
  const nowTs = sql`${at.toISOString()}::timestamptz`;
  const claimed = await claimOne("reminder", at, sql`
      SELECT i2.id,
        CASE WHEN i2.renotified_at IS NULL THEN 1 ELSE greatest(i2.renotify_count, 1) + 1 END AS n,
        CASE WHEN p.renotify_repeat_minutes IS NULL THEN 1 ELSE p.renotify_max END AS max
      FROM sre_incidents i2
      JOIN notification_policies p ON p.project_id = i2.project_id
      WHERE i2.status <> 'resolved' AND i2.acknowledged_at IS NULL AND i2.renotify_stopped_at IS NULL
        AND ${notInPendingOrganization(sql`i2.organization_id`)}
        AND ${notInDeletedProject}
        AND ${notBeingPaged}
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
  `);
  return claimed && { ...claimed.claim, n: Number(claimed.row.n), of: Number(claimed.row.max) };
}

/** Claims one incident unacknowledged E minutes after opening. Organizations take turns (`served`: most recent last),
 * so a mass outage in one does not delay the others; oldest first within each. */
async function claimEscalation(at: Date, skip: string[], served: string[]): Promise<ClaimedEscalation | undefined> {
  const nowTs = sql`${at.toISOString()}::timestamptz`;
  const claimed = await claimOne("escalation", at, sql`
      SELECT i2.id, p.escalate_channel_id, p.escalate_user_id
      FROM sre_incidents i2
      JOIN notification_policies p ON p.project_id = i2.project_id
      WHERE i2.status <> 'resolved' AND i2.acknowledged_at IS NULL AND i2.renotify_stopped_at IS NULL
        AND i2.escalated_at IS NULL
        AND ${notInPendingOrganization(sql`i2.organization_id`)}
        AND ${notInDeletedProject}
        AND ${notBeingPaged}
        AND ${notEscalatedByOnCall}
        AND p.escalate_after_minutes IS NOT NULL
        AND (i2.escalate_retry_at IS NULL OR i2.escalate_retry_at <= ${nowTs})
        AND coalesce(i2.reopened_at, i2.created_at) >= ${nowTs} - make_interval(secs => ${MAX_AGE_MS / 1000})
        AND coalesce(i2.reopened_at, i2.created_at) <= ${nowTs} - make_interval(mins => p.escalate_after_minutes)
        ${skipSql("i2.id", skip)}
      ORDER BY array_position(ARRAY[${sql.join(served.map((id) => sql`${id}`), sql`, `)}]::uuid[], i2.organization_id) NULLS FIRST,
        coalesce(i2.reopened_at, i2.created_at)
  `);
  return (
    claimed && {
      ...claimed.claim,
      channelId: claimed.row.escalate_channel_id ? String(claimed.row.escalate_channel_id) : null,
      userId: claimed.row.escalate_user_id ? String(claimed.row.escalate_user_id) : null,
    }
  );
}

/** Runs the write that ends a claim, and its timeline note with it: a page nobody got is never used up silently.
 * A failed write is logged and the claim runs out: better the same page twice than none. */
async function endClaim(claim: Claim, values: Partial<typeof sreIncidents.$inferInsert>, where: SQL | undefined, note?: Record<string, unknown>) {
  try {
    await db.transaction(async (tx) => {
      const rows = await tx.update(sreIncidents).set(values).where(and(eq(sreIncidents.id, claim.id), where)).returning({ id: sreIncidents.id });
      if (note && rows.length > 0) {
        await tx.insert(sreIncidentTimelineEvents).values({ incidentId: claim.id, eventType: "notification", actorType: "system", eventData: note });
      }
    });
  } catch (error) {
    queueLogger.error({ err: error, incidentId: claim.id }, "Incident page outcome could not be saved; it may be sent again");
  }
}

/**
 * Marks the page used. Also when the claim ran out during a slow send, or it would repeat for ever, but only in the
 * same open period: a reopen starts over and must still be paged.
 */
function markSent(claim: ClaimedReminder | ClaimedEscalation, note?: Record<string, unknown>) {
  const samePeriod = sql`${sreIncidents.reopenedAt}::text IS NOT DISTINCT FROM ${claim.period}::text`;
  return "n" in claim
    ? endClaim(claim, { renotifiedAt: claim.at, renotifyCount: claim.n, renotifyFailures: 0, renotifyRetryAt: null }, and(samePeriod, or(isNull(sreIncidents.renotifiedAt), lt(sreIncidents.renotifyCount, claim.n))), note)
    : endClaim(claim, { escalatedAt: claim.at, escalateFailures: 0, escalateRetryAt: null }, and(samePeriod, isNull(sreIncidents.escalatedAt)), note);
}

/** Tries the page again at `retryAt`. Only while the claim is still ours. */
function release(claim: Claim, failures: number, retryAt: Date | null) {
  return claim.kind === "reminder"
    ? endClaim(claim, { renotifyFailures: failures, renotifyRetryAt: retryAt }, eq(sreIncidents.renotifyRetryAt, claim.lease))
    : endClaim(claim, { escalateFailures: failures, escalateRetryAt: retryAt }, eq(sreIncidents.escalateRetryAt, claim.lease));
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

/** Set at shutdown: the page being sent finishes, no other is started. */
let stopping = false;

/**
 * Sends the one escalation step and due reminders (first after N minutes, then every M minutes, at most K) to incidents
 * still unacknowledged. Escalations go first, also before each next reminder, and are never rate limited. A page held by
 * maintenance, by checks that are all switched off or by the reminder cap gives its claim back without using anything
 * up. A failed send is retried with backoff and given up after MAX_SEND_FAILURES (noted on the timeline). Only real send attempts count toward the
 * per-tick budget, and an org over its reminder cap is skipped for the rest of the tick, so one busy or held org cannot
 * starve the others. Needs only Postgres. Returns the number of pages tried; `stats.failed` counts those that failed
 * everywhere. `now` fixes the clock for tests; otherwise what is due is judged at each claim, as a tick can take minutes.
 */
export async function renotifyUnacknowledgedIncidents(now?: Date, stats?: { failed: number }) {
  const clock = () => now ?? new Date();
  const skip = recentlyHeld(clock());
  /** Not sent and not used up: this tick leaves it alone, a later one takes it again. */
  const giveBack = async (claim: Claim) => {
    skip.push(claim.id);
    await release(claim, claim.attempt - 1, null);
  };
  const isHeld = async (claim: Claim) => {
    // Lazy import: incident-lifecycle imports the notifier.
    const { incidentChecksSwitchedOff } = await import("./incident-lifecycle");
    if (!(await incidentHeldForMaintenance(claim.id, claim.at).catch(() => false)) && !(await incidentChecksSwitchedOff(claim.id).catch(() => false))) return false;
    rememberHeld(claim.id, claim.at);
    return true;
  };
  /** Sends a claimed page and records the outcome. Returns true when something went out. */
  const send = async (claim: ClaimedReminder | ClaimedEscalation, message: Pick<Parameters<typeof notifyIncidentEvent>[0], "event" | "targets" | "reminder">) => {
    let delivered = false;
    const report: { skipped?: boolean } = {};
    // Past the last attempt when earlier ones never finished (the replica died each time).
    if (claim.attempt <= MAX_SEND_FAILURES) {
      try {
        delivered = await notifyIncidentEvent({
          organizationId: claim.organizationId,
          projectId: claim.projectId,
          incidentId: claim.id,
          ...message,
          // Per attempt: with a key per page, the retry after a crash would be dropped as already announced.
          dedupeDiscriminator: `${claim.kind === "reminder" ? "renotify" : "escalate"}:${claim.at.getTime()}`,
          pageId: `${claim.period ?? "opened"}:${"n" in claim ? claim.n : 1}`,
          report,
        });
      } catch (error) {
        queueLogger.error({ err: error, incidentId: claim.id }, `Incident ${claim.kind} send failed`);
      }
    }
    if (delivered !== false) {
      await markSent(claim);
      // Suppressed on purpose (acknowledged or stopped meanwhile): nothing went out.
      return !report.skipped;
    }
    if (stats) stats.failed++;
    if (claim.attempt < MAX_SEND_FAILURES) await release(claim, claim.attempt, new Date(clock().getTime() + retryDelayMs(claim.attempt)));
    // Given up: the page stays used (a later reminder follows the schedule), and the timeline says it never got through.
    else await markSent(claim, { kind: claim.kind, ...message.reminder, reached: 0, failed: true, attempts: MAX_SEND_FAILURES, channels: [], emailed: 0 });
    return false;
  };

  let escalationSends = 0;
  let escalationClaims = 0;
  const served: string[] = [];
  const sendDueEscalations = async () => {
    while (!stopping && escalationSends < MAX_PER_TICK && escalationClaims++ < MAX_CLAIMS_PER_TICK) {
      const claim = await claimEscalation(clock(), skip, served);
      if (!claim) return;
      if (await isHeld(claim)) {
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
      if (!usable) {
        // Terminal: the target was removed. Marked as sent so it neither loops nor passes silently.
        await markSent(claim, { kind: "escalation", reached: 0, channels: [], emailed: 0 });
        continue;
      }
      escalationSends++;
      if (served.includes(claim.organizationId)) served.splice(served.indexOf(claim.organizationId), 1);
      served.push(claim.organizationId);
      await send(claim, { event: "escalated", targets: claim.channelId ? { providerIds: [claim.channelId] } : { userIds: [claim.userId as string] } });
    }
  };
  // The one step that brings in someone new must never wait behind reminders.
  await sendDueEscalations();

  let reminderSends = 0;
  const cappedOrgs: string[] = [];
  for (let claims = 0; !stopping && reminderSends < MAX_PER_TICK && claims < MAX_CLAIMS_PER_TICK; claims++) {
    const claim = await claimReminder(clock(), skip, cappedOrgs);
    if (!claim) break;
    // Maintenance windows extend incidentHeldForMaintenance: a held send gives its claim back, so paging resumes after.
    if (await isHeld(claim)) {
      await giveBack(claim);
      continue;
    }
    if (!(await allowOrgIncidentSend(claim.organizationId, claim.at))) {
      cappedOrgs.push(claim.organizationId);
      await giveBack(claim);
      continue;
    }
    reminderSends++;
    if (await send(claim, { event: "unacknowledged", reminder: { n: claim.n, of: claim.of } })) await recordOrgIncidentSend(claim.organizationId, claim.at);
    await sendDueEscalations();
  }
  return reminderSends + escalationSends;
}

let reminderTimer: ReturnType<typeof setInterval> | undefined;
let reminderTick: { startedAt: number; done: Promise<unknown> } | undefined;
/** Also the stuck ones a later tick took over from: shutdown waits for their send too. */
const unfinishedTicks = new Set<Promise<unknown>>();

/**
 * Runs reminders and escalation every 60 s in every replica (claims keep them apart). A plain timer and not a queue
 * job, so open incidents still escalate while Redis is down. Call it before anything at boot that waits for Redis.
 */
export function startIncidentReminders() {
  if (reminderTimer) return;
  stopping = false;
  reminderTimer = setInterval(() => {
    // A tick stuck on one send must not stop paging in this replica for good.
    if (reminderTick && Date.now() - reminderTick.startedAt < LEASE_MS) return;
    const stats = { failed: 0 };
    const tick = {
      startedAt: Date.now(),
      done: checkedTick("incident-renotify", { type: "interval", value: 1, unit: "minute" }, () => renotifyUnacknowledgedIncidents(undefined, stats))
        .then((total) => {
          // Not a failed check-in: an idle replica's next one would clear it. A single failure is likely one dead channel.
          if (total > 1 && stats.failed === total) reportProblem("Every incident reminder and escalation of a tick failed", ["incident-renotify-failed"], { total });
        })
        .catch((error) => queueLogger.error({ err: error }, "Incident reminder tick failed"))
        .finally(() => {
          unfinishedTicks.delete(tick.done);
          if (reminderTick === tick) reminderTick = undefined;
        }),
    };
    unfinishedTicks.add(tick.done);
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
  stopping = true;
  worker = undefined;
  queue = undefined;
  await Promise.allSettled([w?.close(), q?.close(), ...unfinishedTicks]);
}
