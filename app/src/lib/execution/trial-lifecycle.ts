import { liveJob, liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lte, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import {
  executionEntitlements,
  jobs,
  member,
  monitors,
  organization,
  setupEmailChoices,
  statusPages,
  tests,
  trialSuspensions,
  user,
} from "@/db/schema";
import type { TrialNotificationKind } from "@/emails";
import { db } from "@/utils/db";
import { hasPaidAccess } from "@/lib/execution/trial-limits";
import catalog from "@/lib/billing/plan-catalog.json";
import { applyFreePlan, exceedsFreePlan, getFreeLimits, hasNoSubscription, noSubscriptionInForce, restoreFreePlanChanges } from "@/lib/billing/free-plan";
import { notInDeletedProject } from "@/lib/middleware/plan-limit-lock";
import { HEARTBEAT_ANCHOR_ON_RESUME } from "@/lib/monitor-response";

/** How many expired trials one run processes; the rest are picked up on the next run. */
const BATCH_SIZE = 50;
/** How long one run keeps draining batches of expired trials. */
const DRAIN_BUDGET_MS = 20_000;

/**
 * Stops the repeatable BullMQ schedule of paused monitors. The scheduled job is a no-op for a paused
 * monitor, but it keeps firing and would be the only trace of a stale schedule after a restart.
 * Best effort: a failure here must not undo the lifecycle change.
 */
export async function unscheduleMonitors(
  monitorRows: Array<{ id: string; scheduledJobId: string | null }>,
  database: Pick<typeof db, "select" | "update">,
): Promise<void> {
  if (!monitorRows.length) return;
  const { deleteScheduledMonitor } = await import("@/lib/monitor-scheduler");
  for (const row of monitorRows) {
    try {
      // Unscheduling runs after the pause committed; a resubscribe in between resumed and rescheduled
      // the monitor, so only clear the schedule of a monitor that is still paused.
      const stillPaused = await database
        .update(monitors)
        .set({ scheduledJobId: null })
        .where(and(eq(monitors.id, row.id), eq(monitors.status, "paused")))
        .returning({ id: monitors.id });
      if (!stillPaused.length) continue;
      // scheduleMonitor keys the repeatable by monitor id; a legacy scheduledJobId may differ.
      if (row.scheduledJobId && row.scheduledJobId !== row.id) await deleteScheduledMonitor(row.scheduledJobId);
      await deleteScheduledMonitor(row.id);
      // A resume that landed between the null write and the Redis delete lost its fresh schedule.
      const [current] = await database
        .select({ status: monitors.status })
        .from(monitors)
        .where(eq(monitors.id, row.id));
      if (current && current.status !== "paused") await rescheduleMonitors([row.id], database);
    } catch (error) {
      console.error(`Failed to unschedule monitor ${row.id}:`, error);
    }
  }
}

/**
 * Re-creates the schedule of monitors resumed by a subscription. The status was set to pending, so
 * the first check sets the real state. Best effort: the webhook has already saved the subscription.
 */
async function rescheduleMonitors(
  monitorIds: string[],
  database: Pick<typeof db, "select" | "update">,
): Promise<void> {
  if (!monitorIds.length) return;
  const { scheduleMonitor } = await import("@/lib/monitor-scheduler");
  const rows = await database
    .select()
    .from(monitors)
    // Same gate as the scheduler's repair sweep: a monitor paused, disabled or deleted since it was resumed stays unscheduled.
    .where(
      and(
        inArray(monitors.id, monitorIds),
        ne(monitors.status, "paused"),
        eq(monitors.enabled, true),
        liveMonitor(),
        notInDeletedProject(monitors.projectId),
      ),
    );
  for (const monitor of rows) {
    if (monitor.type === "heartbeat" || !monitor.frequencyMinutes || monitor.frequencyMinutes <= 0) continue;
    try {
      const schedulerId = await scheduleMonitor({
        monitorId: monitor.id,
        frequencyMinutes: monitor.frequencyMinutes,
        jobData: {
          monitorId: monitor.id,
          projectId: monitor.projectId ?? undefined,
          type: monitor.type as never,
          target: monitor.target,
          config: monitor.config as never,
          frequencyMinutes: monitor.frequencyMinutes,
        },
        retryLimit: 3,
      });
      await database
        .update(monitors)
        .set({ scheduledJobId: schedulerId })
        .where(eq(monitors.id, monitor.id));
    } catch (error) {
      console.error(`Failed to reschedule monitor ${monitor.id} after trial:`, error);
    }
  }
}

export interface TrialEndResult {
  organizations: number;
  monitorsPaused: number;
  statusPagesArchived: number;
}

type FreePlanChange = { running: Array<{ id: string; scheduledJobId: string | null }>; slowed: string[] };
const NO_CHANGE: FreePlanChange = { running: [], slowed: [] };

type Database = Pick<typeof db, "select" | "selectDistinct" | "transaction" | "update">;

/**
 * Ends every expired trial exactly once by moving the organization to the Free plan: its oldest
 * monitors and status page keep running, the rest is paused and archived.
 * Nothing is deleted: each change is recorded in trial_suspensions so
 * subscribing restores the organization's setup. Safe to run repeatedly.
 */
export async function endExpiredTrials(
  options: { now?: Date; database?: Database } = {},
): Promise<TrialEndResult> {
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  const result: TrialEndResult = {
    organizations: 0,
    monitorsPaused: 0,
    statusPagesArchived: 0,
  };

  const processExpired = async (expired: Array<{ organizationId: string }>) => {
  for (const { organizationId } of expired) {
    try {
    const paused = await database.transaction(async (tx): Promise<FreePlanChange> => {
      // Serialize with a concurrent subscription or restore for this organization.
      const [org] = await tx
        .select()
        .from(organization)
        .where(eq(organization.id, organizationId))
        .for("update");
      const markEnded = () =>
        tx
          .update(executionEntitlements)
          .set({ lifecycleEndedAt: now })
          .where(
            and(
              eq(executionEntitlements.organizationId, organizationId),
              isNull(executionEntitlements.lifecycleEndedAt),
            ),
          );

      // A paying organization keeps everything; only record that the trial is over.
      if (!org || hasPaidAccess(org, now)) {
        await markEnded();
        return NO_CHANGE;
      }

      // Active or past due without paid access is a billing problem, not a Free account: look again on the next run.
      if (!hasNoSubscription(org, now)) {
        failed.push(organizationId);
        return NO_CHANGE;
      }

      const { running, published, slowed } = await applyFreePlan(tx, organizationId, now);
      await markEnded();

      result.organizations += 1;
      result.monitorsPaused += running.length;
      result.statusPagesArchived += published.length;
      return { running, slowed };
    });
    // Only after the commit, so a rolled-back pause never loses a schedule.
    toUnschedule.push(...paused.running);
    toReschedule.push(...paused.slowed);
    } catch (error) {
      // One organization's lock timeout or constraint failure must not starve the rest of the batch.
      failed.push(organizationId);
      console.error(`Failed to end trial for org ${organizationId}:`, error);
    }
  }
  };

  const toUnschedule: FreePlanChange["running"] = [];
  const toReschedule: string[] = [];
  // Organizations that failed or have a billing problem are skipped for the rest of it, so one stuck organization cannot starve the others.
  const failed: string[] = [];
  const deadline = Date.now() + DRAIN_BUDGET_MS;
  // A cohort of trials that began together also ends together: keep draining batches (within a time
  // budget) instead of leaving most of them running until later runs of the job.
  for (;;) {
    const expired = await database
      .select({ organizationId: executionEntitlements.organizationId })
      .from(executionEntitlements)
      .where(
        and(
          lte(executionEntitlements.expiresAt, now),
      failed.length > 0 ? notInArray(executionEntitlements.organizationId, failed) : undefined,
          isNull(executionEntitlements.lifecycleEndedAt),
        ),
      )
      .orderBy(executionEntitlements.expiresAt)
      .limit(BATCH_SIZE);
    await processExpired(expired);
    if (expired.length < BATCH_SIZE || Date.now() >= deadline) break;
  }

  // After every transaction has committed, so a rolled-back pause never loses a schedule.
  await unscheduleMonitors(toUnschedule, database);
  await rescheduleMonitors(toReschedule, database);

  return result;
}

/**
 * Moves organizations whose subscription ended to the Free plan: revoked (status none after a subscription) or
 * canceled with the paid period over. Never past_due or a canceled period still running. An
 * organization still inside its trial keeps its trial limits. Reuses trial_suspensions, so
 * subscribing again restores everything. Only an organization that runs more than Free allows is
 * picked, so a Free account is left alone on every later run.
 */
export async function suspendLapsedOrganizations(
  options: { now?: Date; database?: Database } = {},
): Promise<TrialEndResult> {
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  const result: TrialEndResult = { organizations: 0, monitorsPaused: 0, statusPagesArchived: 0 };
  const toUnschedule: FreePlanChange["running"] = [];
  const toReschedule: string[] = [];
  const limits = await getFreeLimits(database);
  // Organizations that failed or turned out paid under the lock are skipped for the rest of this run,
  // so one stuck organization cannot starve the others.
  const skip: string[] = [];
  const deadline = Date.now() + DRAIN_BUDGET_MS;
  for (;;) {
    const candidates = await database
      .select({ id: organization.id })
      .from(organization)
      .where(
        and(
          skip.length ? notInArray(organization.id, skip) : undefined,
          // The trial end runs once, so an organization that never paid is checked here too once it has passed.
          or(
            isNotNull(organization.polarCustomerId),
            exists(
              database
                .select({ one: sql`1` })
                .from(executionEntitlements)
                .where(and(eq(executionEntitlements.organizationId, organization.id), isNotNull(executionEntitlements.lifecycleEndedAt))),
            ),
          ),
          noSubscriptionInForce(now),
          // Trial organizations are handled by endExpiredTrials once their trial is over.
          notExists(
            database
              .select({ one: sql`1` })
              .from(executionEntitlements)
              .where(and(eq(executionEntitlements.organizationId, organization.id), gt(executionEntitlements.expiresAt, now))),
          ),
          exceedsFreePlan(limits),
        ),
      )
      .orderBy(organization.id)
      .limit(BATCH_SIZE);

    for (const { id } of candidates) {
      try {
        const paused = await database.transaction(async (tx): Promise<FreePlanChange> => {
          // Serialize with a concurrent subscription, then re-check under the lock.
          const [org] = await tx.select().from(organization).where(eq(organization.id, id)).for("update");
          if (!org || !hasNoSubscription(org, now)) return NO_CHANGE;
          const { running, published, slowed } = await applyFreePlan(tx, id, now);
          result.organizations += 1;
          result.monitorsPaused += running.length;
          result.statusPagesArchived += published.length;
          return { running, slowed };
        });
        // Handled once per run, whatever the outcome: a row the sweep cannot bring within Free must not loop.
        skip.push(id);
        toUnschedule.push(...paused.running);
        toReschedule.push(...paused.slowed);
      } catch (error) {
        skip.push(id);
        console.error(`Failed to suspend lapsed org ${id}:`, error);
      }
    }
    if (candidates.length < BATCH_SIZE || Date.now() >= deadline) break;
  }
  await unscheduleMonitors(toUnschedule, database);
  await rescheduleMonitors(toReschedule, database);
  return result;
}

/**
 * Brings back what the trial end paused or archived once the organization
 * subscribes. A resource the user changed since is left as they set it. Does nothing unless the
 * organization has paid access now: a cancellation may have arrived after the caller looked.
 */
export async function restoreTrialSuspensions(
  organizationId: string,
  database: Pick<typeof db, "transaction" | "select" | "update"> = db,
): Promise<{ monitorsResumed: number; statusPagesRestored: number }> {
  const resumedIds: string[] = [];
  const result = await database.transaction(async (tx) => {
    const [org] = await tx.select().from(organization).where(eq(organization.id, organizationId)).for("update");
    if (!org || !hasPaidAccess(org, new Date())) return { monitorsResumed: 0, statusPagesRestored: 0 };
    const rows = await tx
      .select()
      .from(trialSuspensions)
      .where(eq(trialSuspensions.organizationId, organizationId));
    const monitorIds = rows
      .filter((row) => row.resourceType === "monitor")
      .map((row) => row.resourceId);
    const pageIds = rows
      .filter((row) => row.resourceType === "status_page")
      .map((row) => row.resourceId);
    const now = new Date();

    // shortcut: system resume skips the agent-worker gate (it must not fail), so an agent monitor can queue during the rollout window; upgrade if that proves noisy.
    // A resumed monitor starts as pending so its first check sets the real state.
    const resumed = monitorIds.length
      ? await tx
          .update(monitors)
          .set({ status: "pending", updatedAt: now, heartbeatState: HEARTBEAT_ANCHOR_ON_RESUME })
          .where(
            and(
              inArray(monitors.id, monitorIds),
              eq(monitors.status, "paused"),
              // A monitor the user disabled or is deleting stays paused rather than pending with no schedule.
              eq(monitors.enabled, true),
              liveMonitor(),
              // A project deleted while suspended stays stopped.
              notInDeletedProject(monitors.projectId),
            ),
          )
          .returning({ id: monitors.id })
      : [];
    const restored = pageIds.length
      ? await tx
          .update(statusPages)
          .set({ status: "published", updatedAt: now })
          .where(
            and(
              inArray(statusPages.id, pageIds),
              eq(statusPages.status, "archived"),
              notInDeletedProject(statusPages.projectId),
            ),
          )
          .returning({ id: statusPages.id })
      : [];
    const unslowed = rows.some((row) => row.previousSettings)
      ? await restoreFreePlanChanges(tx, rows, (await getFreeLimits(tx)).minCheckIntervalMinutes)
      : [];
    // Only the rows read here: a suspension committed meanwhile must survive for the next restore. So must one whose
    // project is deleted but can still come back: the paid reconcile restores it after the project is restored.
    if (rows.length)
      await tx
        .delete(trialSuspensions)
        .where(
          and(
            inArray(trialSuspensions.id, rows.map((row) => row.id)),
            sql`NOT EXISTS (SELECT 1 FROM ${monitors} WHERE ${trialSuspensions.resourceType} = 'monitor' AND ${monitors.id} = ${trialSuspensions.resourceId} AND NOT ${notInDeletedProject(monitors.projectId)})`,
            sql`NOT EXISTS (SELECT 1 FROM ${statusPages} WHERE ${trialSuspensions.resourceType} = 'status_page' AND ${statusPages.id} = ${trialSuspensions.resourceId} AND NOT ${notInDeletedProject(statusPages.projectId)})`,
          ),
        );

    resumedIds.push(...new Set([...resumed.map((row) => row.id), ...unslowed]));
    return {
      monitorsResumed: resumed.length,
      statusPagesRestored: restored.length,
    };
  });
  // Scheduling is a Redis side effect, so it runs once the status change is written.
  await rescheduleMonitors(resumedIds, database);
  return result;
}

/**
 * Safety net for the activation webhook: restoring is best effort there, so a failure would leave a
 * paying organization paused. Any organization with outstanding suspensions that now has paid access
 * is restored here on every lifecycle run. Idempotent.
 */
export async function reconcilePaidTrialSuspensions(
  options: { now?: Date; database?: Database & Pick<typeof db, "update"> } = {},
): Promise<{ organizations: number; monitorsResumed: number; statusPagesRestored: number }> {
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  const result = { organizations: 0, monitorsResumed: 0, statusPagesRestored: 0 };
  // Filter on paid access in SQL: expired trials that never subscribe keep their rows forever, and
  // they must not fill the batch ahead of a paying organization that still needs its restore.
  const orgs = await database
    .selectDistinct({
      id: organization.id,
      polarCustomerId: organization.polarCustomerId,
      subscriptionPlan: organization.subscriptionPlan,
      subscriptionStatus: organization.subscriptionStatus,
      subscriptionEndsAt: organization.subscriptionEndsAt,
    })
    .from(trialSuspensions)
    .innerJoin(organization, eq(organization.id, trialSuspensions.organizationId))
    .where(
      and(
        isNotNull(organization.polarCustomerId),
        inArray(organization.subscriptionPlan, ["plus", "pro"]),
        or(
          inArray(organization.subscriptionStatus, ["active", "past_due"]),
          and(eq(organization.subscriptionStatus, "canceled"), gt(organization.subscriptionEndsAt, now)),
        ),
      ),
    )
    .limit(BATCH_SIZE);
  for (const org of orgs) {
    if (!hasPaidAccess(org, now)) continue;
    try {
      const restored = await restoreTrialSuspensions(org.id, database);
      result.organizations += 1;
      result.monitorsResumed += restored.monitorsResumed;
      result.statusPagesRestored += restored.statusPagesRestored;
    } catch (error) {
      console.error(`Failed to restore trial resources for org ${org.id}:`, error);
    }
  }
  return result;
}

export interface TrialReminderDelivery {
  kind: TrialNotificationKind;
  organizationId: string;
  organizationName: string;
  daysRemaining: number;
  /** Browser minutes the trial includes; named in the browser usage emails. */
  browserMinutes: number;
  /** Monitors the end of the trial will pause (ending) or did pause (ended). */
  monitorCount: number;
  /** Status pages it will archive or did archive. */
  statusPageCount: number;
  /** No monitor, status page, test or job. */
  isEmpty: boolean;
  recipients: string[];
  /** Tip only: user ids by address, for each person's unsubscribe link. */
  optOutUserIds?: Record<string, string>;
}

/** Sends one reminder. Not `done` means try again on the next run; `serverFailed` means every other email would fail too. */
export type DeliverTrialReminder = (
  delivery: TrialReminderDelivery,
) => Promise<{ done: boolean; serverFailed?: boolean }>;

export interface TrialReminderResult {
  welcome: number;
  day3Tip: number;
  ending: number;
  ended: number;
  browserHalf: number;
  browserFull: number;
}

const DAY_MS = 86_400_000;
const REMINDER_BATCH_SIZE = 50;

const REMINDER_COLUMN = {
  welcome: executionEntitlements.welcomeNotifiedAt,
  day3Tip: executionEntitlements.day3TipNotifiedAt,
  ending: executionEntitlements.endingNotifiedAt,
  ended: executionEntitlements.endedNotifiedAt,
  browserHalf: executionEntitlements.browserHalfNotifiedAt,
  browserFull: executionEntitlements.browserFullNotifiedAt,
} as const;

/** Trials that currently qualify for the reminder, never one already sent. */
function reminderCondition(kind: TrialNotificationKind, now: Date) {
  const ends = executionEntitlements.expiresAt;
  const started = executionEntitlements.trialStartedAt;
  // The welcome goes to a trial that started in the last two days, so a few missed runs do not lose it. The migration
  // marked every trial that existed at deploy as welcomed, so only trials created after it are ever sent one.
  if (kind === "welcome") {
    return and(
      gt(ends, now),
      isNotNull(started),
      gt(started, new Date(now.getTime() - 2 * DAY_MS)),
      isNull(executionEntitlements.welcomeNotifiedAt),
    );
  }
  // Day 3 to day 6: a missed run still delivers it, and a trial that is already further along never gets a "day 3" tip.
  if (kind === "day3Tip") {
    return and(
      gt(ends, now),
      isNotNull(started),
      lte(started, new Date(now.getTime() - 3 * DAY_MS)),
      gt(started, new Date(now.getTime() - 6 * DAY_MS)),
      isNull(executionEntitlements.day3TipNotifiedAt),
      // It teaches synthetic monitors: only for an account that has started and has none yet. Held rows stay
      // unmarked, so someone who sets up on day 5 still gets it.
      sql`(EXISTS (SELECT 1 FROM ${monitors} WHERE ${monitors.organizationId} = ${executionEntitlements.organizationId} AND ${liveMonitor()} AND ${notInDeletedProject(monitors.projectId)})
        OR EXISTS (SELECT 1 FROM ${tests} WHERE ${tests.organizationId} = ${executionEntitlements.organizationId} AND ${notInDeletedProject(tests.projectId)}))`,
      sql`NOT EXISTS (SELECT 1 FROM ${monitors} WHERE ${monitors.organizationId} = ${executionEntitlements.organizationId} AND ${monitors.type} = 'synthetic_test' AND ${liveMonitor()} AND ${notInDeletedProject(monitors.projectId)})`,
      // Not within a day of a setup reminder to one of its owners or admins.
      sql`NOT EXISTS (SELECT 1 FROM lifecycle_emails l JOIN member m ON m.user_id = l.user_id
        WHERE m.organization_id = ${executionEntitlements.organizationId} AND m.role IN ('org_owner', 'org_admin')
        AND l.kind = 'setupNudge' AND l.status IN ('claimed', 'sent') AND l.claimed_at > ${new Date(now.getTime() - DAY_MS).toISOString()}::timestamptz)`,
    );
  }
  if (kind === "ending") {
    return and(
      gt(ends, now),
      lte(ends, new Date(now.getTime() + 3 * DAY_MS)),
      isNull(executionEntitlements.endingNotifiedAt),
    );
  }
  const used = executionEntitlements.playwrightUsedMs;
  const budget = executionEntitlements.playwrightBudgetMs;
  // Usage emails only matter while the trial runs. Half excludes a fully used allowance, so a jump straight
  // past 100% sends the one email that is true, not two at once.
  if (kind === "browserHalf") {
    return and(
      gt(ends, now),
      sql`${used} * 2 >= ${budget} AND ${budget} - ${used} >= ${MIN_BROWSER_RUN_MS}`,
      isNull(executionEntitlements.browserHalfNotifiedAt),
    );
  }
  if (kind === "browserFull") {
    return and(
      gt(ends, now),
      sql`${budget} - ${used} < ${MIN_BROWSER_RUN_MS}`,
      isNull(executionEntitlements.browserFullNotifiedAt),
    );
  }
  // Seven days: an address that always refuses mail is not tried for ever.
  return and(
    lte(ends, now),
    gt(ends, new Date(now.getTime() - 7 * DAY_MS)),
    isNotNull(executionEntitlements.lifecycleEndedAt),
    isNull(executionEntitlements.endedNotifiedAt),
  );
}

/** Mirrors the worker's MIN_RESERVED_RUN_MS: below this much allowance no browser run is admitted, so the allowance counts as used up. */
const MIN_BROWSER_RUN_MS = 5_000;

const MARK_SENT_ATTEMPTS = 3;

/** What the trial end will pause (matching applyFreePlan) or, once ended, what it recorded. */
function resourceCounts(kind: TrialNotificationKind) {
  const org = executionEntitlements.organizationId;
  const suspended = (type: "monitor" | "status_page") =>
    sql`${trialSuspensions.organizationId} = ${org} AND ${trialSuspensions.resourceType} = ${type}`;
  return {
    monitorCount: kind === "ended"
      ? sql<number>`(SELECT count(*)::int FROM ${trialSuspensions} JOIN ${monitors} ON ${monitors.id} = ${trialSuspensions.resourceId} WHERE ${suspended("monitor")} AND ${liveMonitor()} AND ${notInDeletedProject(monitors.projectId)})`
      : sql<number>`(SELECT (count(*) - least(${catalog.free.limits.maxMonitors}, count(*) FILTER (WHERE ${monitors.type} <> 'synthetic_test')))::int FROM ${monitors} WHERE ${monitors.organizationId} = ${org} AND ${monitors.status} <> 'paused' AND ${liveMonitor()} AND ${notInDeletedProject(monitors.projectId)})`,
    statusPageCount: kind === "ended"
      ? sql<number>`(SELECT count(*)::int FROM ${trialSuspensions} JOIN ${statusPages} ON ${statusPages.id} = ${trialSuspensions.resourceId} WHERE ${suspended("status_page")} AND ${notInDeletedProject(statusPages.projectId)})`
      : sql<number>`(SELECT greatest(0, count(*) - ${catalog.free.limits.maxStatusPages})::int FROM ${statusPages} WHERE ${statusPages.organizationId} = ${org} AND ${statusPages.status} = 'published' AND ${notInDeletedProject(statusPages.projectId)})`,
    isEmpty: sql<boolean>`(NOT EXISTS (SELECT 1 FROM ${monitors} WHERE ${monitors.organizationId} = ${org} AND ${liveMonitor()})
      AND NOT EXISTS (SELECT 1 FROM ${statusPages} WHERE ${statusPages.organizationId} = ${org})
      AND NOT EXISTS (SELECT 1 FROM ${tests} WHERE ${tests.organizationId} = ${org})
      AND NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.organizationId} = ${org} AND ${liveJob()}))`,
  };
}

/**
 * Records a reminder that was already delivered. Marking before the send would lose a warning when
 * delivery fails, so a failed write is retried briefly instead; if it still fails the next run may
 * resend once, which is the cheaper error. It never throws, so one write failure cannot stop the batch.
 */
async function markSentAfterDelivery(mark: () => PromiseLike<unknown>, organizationId: string, kind: string) {
  for (let attempt = 1; attempt <= MARK_SENT_ATTEMPTS; attempt++) {
    try {
      await mark();
      return;
    } catch (error) {
      if (attempt === MARK_SENT_ATTEMPTS) console.error(`Trial ${kind} reminder for org ${organizationId} was sent but not recorded:`, error);
      else await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/**
 * Emails the organization owners when the trial starts, on day 3, in its last
 * three days, and after it ends. Each reminder is sent at most once, only to verified
 * owners, and never to an organization that has since subscribed. A reminder
 * that could not be delivered is retried on the next run, and a failing mail
 * server ends the run.
 */
export async function sendTrialReminders(options: {
  deliver: DeliverTrialReminder;
  now?: Date;
  database?: Pick<typeof db, "select" | "update">;
}): Promise<TrialReminderResult> {
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  const result: TrialReminderResult = { welcome: 0, day3Tip: 0, ending: 0, ended: 0, browserHalf: 0, browserFull: 0 };

  for (const kind of ["welcome", "day3Tip", "ending", "ended", "browserHalf", "browserFull"] as const) {
    const due = await database
      .select({
        organizationId: executionEntitlements.organizationId,
        expiresAt: executionEntitlements.expiresAt,
        playwrightBudgetMs: executionEntitlements.playwrightBudgetMs,
        name: organization.name,
        polarCustomerId: organization.polarCustomerId,
        subscriptionPlan: organization.subscriptionPlan,
        subscriptionStatus: organization.subscriptionStatus,
        subscriptionEndsAt: organization.subscriptionEndsAt,
        ...resourceCounts(kind),
      })
      .from(executionEntitlements)
      .innerJoin(
        organization,
        eq(organization.id, executionEntitlements.organizationId),
      )
      // Not marked as sent: the deletion can still be cancelled.
      .where(and(reminderCondition(kind, now), notInPendingOrganization(executionEntitlements.organizationId)))
      // Soonest to close first. Ended runs newest first, which keeps addresses that always fail at the back.
      .orderBy(kind === "ended" ? desc(executionEntitlements.expiresAt) : asc(executionEntitlements.expiresAt))
      .limit(REMINDER_BATCH_SIZE);

    const markSent = (organizationId: string) =>
      database
        .update(executionEntitlements)
        .set({ [columnKey(kind)]: now })
        .where(
          and(
            eq(executionEntitlements.organizationId, organizationId),
            isNull(REMINDER_COLUMN[kind]),
          ),
        );

    for (const entry of due) {
      try {
        // A subscriber does not need trial reminders; record it so it is not reconsidered.
        if (hasPaidAccess(entry, now)) {
          await markSent(entry.organizationId);
          continue;
        }
        const owners = await database
          .select({
            id: user.id,
            email: user.email,
            role: member.role,
            allowsTips: sql<boolean>`EXISTS (SELECT 1 FROM ${setupEmailChoices} WHERE ${setupEmailChoices.userId} = ${user.id} AND ${setupEmailChoices.allowed})`,
          })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(
            and(
              eq(member.organizationId, entry.organizationId),
              inArray(member.role, ["org_owner", "org_admin"]),
              eq(user.emailVerified, true),
              or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
            ),
          );
        // Owners first; when none has a verified address, the admins hear about the trial instead.
        const owned = owners.filter((owner) => owner.role === "org_owner");
        // The tip needs the person's yes; emails about the trial and usage do not. Applied after choosing owners or
        // admins, so an owner's no does not pass the tip on to the admins.
        const chosen = (owned.length ? owned : owners).filter((owner) => kind !== "day3Tip" || owner.allowsTips);
        const recipients = [...new Set(chosen.map((owner) => owner.email))];
        if (recipients.length === 0) {
          await markSent(entry.organizationId);
          continue;
        }
        const { done, serverFailed } = await options.deliver({
          kind,
          organizationId: entry.organizationId,
          organizationName: entry.name,
          daysRemaining: Math.max(
            0,
            Math.ceil((entry.expiresAt.getTime() - now.getTime()) / DAY_MS),
          ),
          browserMinutes: Math.floor(entry.playwrightBudgetMs / 60_000),
          monitorCount: entry.monitorCount,
          statusPageCount: entry.statusPageCount,
          isEmpty: entry.isEmpty,
          recipients,
          ...(kind === "day3Tip"
            ? { optOutUserIds: Object.fromEntries(owners.map((owner) => [owner.email, owner.id])) }
            : {}),
        });
        if (done) {
          await markSentAfterDelivery(() => markSent(entry.organizationId), entry.organizationId, kind);
          result[kind] += 1;
        }
        // Going on could mark a whole batch as sent when the server drops every connection late.
        if (serverFailed) return result;
      } catch (error) {
        // One account's failure must not hold up everyone else's emails.
        console.error(`Trial ${kind} reminder for org ${entry.organizationId} failed:`, error instanceof Error ? error.name : "unknown error");
      }
    }
  }

  return result;
}

function columnKey(kind: TrialNotificationKind) {
  return {
    welcome: "welcomeNotifiedAt",
    day3Tip: "day3TipNotifiedAt",
    ending: "endingNotifiedAt",
    ended: "endedNotifiedAt",
    browserHalf: "browserHalfNotifiedAt",
    browserFull: "browserFullNotifiedAt",
  }[kind];
}
