import { and, asc, eq, inArray, isNull, ne, not, or, sql, type SQL } from "drizzle-orm";
import { monitors, organization, planLimits, statusPages, trialSuspensions, type MonitorConfig } from "@/db/schema";
import type { FreePlanPreviousSettings } from "@/db/schema/execution-entitlements";
import { liveMonitor } from "@/lib/deletion/visibility";
import { getActiveTrial, hasPaidAccess, type PaidAccessFields } from "@/lib/execution/trial-limits";
import { isPolarEnabled } from "@/lib/feature-flags";
import { notInDeletedProject } from "@/lib/middleware/plan-limit-lock";
import { db } from "@/utils/db";

/** Free checks run from one location; there is no plan column for it because every other plan has no limit. */
export const FREE_MAX_LOCATIONS = 1;

export const FREE_UPGRADE_MESSAGE = "This is not included in the Free plan. Upgrade to Plus to use it.";
export const FREE_RUN_MESSAGE = "Running tests and jobs is not included in the Free plan. Upgrade to Plus to run them.";
export const FREE_BROWSER_MONITOR_MESSAGE = "Browser monitors are not included in the Free plan. Upgrade to Plus to use them.";

type Reader = Pick<typeof db, "select">;
type Writer = Pick<typeof db, "select" | "insert" | "update">;

/**
 * No paid subscription is in force or being set up. An `active` or `past_due` organization that fails the paid check
 * is a billing problem (no plan bound yet, removed customer), not a Free account, and stays refused.
 */
export function hasNoSubscription(org: PaidAccessFields, now = new Date()): boolean {
  return org.subscriptionPlan !== "unlimited" &&
    org.subscriptionStatus !== "active" && org.subscriptionStatus !== "past_due" &&
    !hasPaidAccess(org, now);
}

/** Whether the organization is on the Free plan: worked out, never stored. Paid access first, then an active trial, then Free. */
export async function isOnFreePlan(
  organizationId: string,
  database: Pick<typeof db, "select" | "query"> = db,
): Promise<boolean> {
  if (!isPolarEnabled()) return false;
  const [org] = await database.select({
    polarCustomerId: organization.polarCustomerId, subscriptionPlan: organization.subscriptionPlan,
    subscriptionStatus: organization.subscriptionStatus, subscriptionEndsAt: organization.subscriptionEndsAt,
  }).from(organization).where(eq(organization.id, organizationId)).limit(1);
  return !!org && hasNoSubscription(org) && !(await getActiveTrial(organizationId, database));
}

export async function getFreeLimits(database: Reader = db): Promise<typeof planLimits.$inferSelect> {
  const [row] = await database.select().from(planLimits).where(eq(planLimits.plan, "free")).limit(1);
  // Never guess: a missing row must not pause anything or lift a limit.
  if (!row) throw new Error("Plan limits not found for plan: free");
  return row;
}

const configuredLocations = sql`${monitors.config} #> '{locationConfig,locations}'`;
const tooManyLocations = sql`(jsonb_typeof(${configuredLocations}) = 'array' AND jsonb_array_length(${configuredLocations}) > ${FREE_MAX_LOCATIONS})`;
/** A heartbeat costs no check of ours: its interval only says when a ping is late, so it is never slowed. */
const tooFrequent = (minutes: number) => sql`(${monitors.type} <> 'heartbeat' AND ${monitors.frequencyMinutes} < ${minutes})`;
const isBrowserMonitor = eq(monitors.type, "synthetic_test");

const activeMonitor = (organizationId: SQL | string | typeof organization.id) => and(
  eq(monitors.organizationId, organizationId), ne(monitors.status, "paused"), liveMonitor(),
);
const livePage = (organizationId: SQL | string | typeof organization.id) => and(
  eq(statusPages.organizationId, organizationId), eq(statusPages.status, "published"),
);

/**
 * True for an organization row that runs more than Free allows. A healthy Free account must not match: the sweep
 * would otherwise pick it on every run and starve the ones behind it.
 */
export function exceedsFreePlan(limits: { maxMonitors: number; minCheckIntervalMinutes: number; maxStatusPages: number }): SQL {
  return or(
    sql`(SELECT count(*) FROM ${monitors} WHERE ${activeMonitor(organization.id)}) > ${limits.maxMonitors}`,
    sql`EXISTS (SELECT 1 FROM ${monitors} WHERE ${activeMonitor(organization.id)} AND (${isBrowserMonitor} OR ${not(notInDeletedProject(monitors.projectId))}
      OR ${tooFrequent(limits.minCheckIntervalMinutes)} OR ${tooManyLocations}))`,
    sql`(SELECT count(*) FROM ${statusPages} WHERE ${livePage(organization.id)}) > ${limits.maxStatusPages}`,
    sql`EXISTS (SELECT 1 FROM ${statusPages} WHERE ${livePage(organization.id)} AND (${statusPages.customDomainVerified} OR ${not(notInDeletedProject(statusPages.projectId))}))`,
  )!;
}

/**
 * Slows running monitors to what Free allows (5 minutes, one location) and remembers the old values for an upgrade.
 * Returns the changed rows; the caller reschedules them after its commit.
 */
export async function slowMonitorsToFree(tx: Writer, organizationId: string, monitorIds: string[], minMinutes: number) {
  if (!monitorIds.length) return [];
  const rows = await tx.select().from(monitors).where(and(
    eq(monitors.organizationId, organizationId), inArray(monitors.id, monitorIds), or(tooFrequent(minMinutes), tooManyLocations))).for("update");
  const changed = [];
  for (const row of rows) {
    const locations = (row.config as MonitorConfig | null)?.locationConfig?.locations;
    const previous: FreePlanPreviousSettings = {
      ...(row.type !== "heartbeat" && row.frequencyMinutes !== null && row.frequencyMinutes < minMinutes ? { frequencyMinutes: row.frequencyMinutes } : {}),
      ...(locations && locations.length > FREE_MAX_LOCATIONS ? { locations } : {}),
    };
    // The first record wins: it holds what the paid plan ran with, not a later edit on Free.
    await tx.insert(trialSuspensions).values({
      organizationId, resourceType: "monitor_settings", resourceId: row.id, previousStatus: row.status, previousSettings: previous,
    }).onConflictDoNothing();
    const [updated] = await tx.update(monitors).set({
      updatedAt: new Date(),
      ...(previous.frequencyMinutes ? { frequencyMinutes: minMinutes } : {}),
      // Only the one key: the worker keeps its own state in the same column.
      ...(previous.locations ? { config: sql`jsonb_set(${monitors.config}, '{locationConfig,locations}', jsonb_build_array(${configuredLocations} -> 0))` } : {}),
    }).where(eq(monitors.id, row.id)).returning();
    if (updated) changed.push(updated);
  }
  return changed;
}

/** A page on Free is served on its Supercheck address only. The domain is remembered, and set back on upgrade. */
export async function detachCustomDomains(tx: Writer, organizationId: string, pageIds: string[]): Promise<void> {
  if (!pageIds.length) return;
  const detached = await tx.update(statusPages).set({ customDomainVerified: false, customDomainClaimedAt: new Date() }).where(and(
    eq(statusPages.organizationId, organizationId), inArray(statusPages.id, pageIds), eq(statusPages.customDomainVerified, true),
  )).returning({ id: statusPages.id, customDomain: statusPages.customDomain });
  const rows = detached.filter((page) => page.customDomain).map((page) => ({
    organizationId, resourceType: "status_page_domain" as const, resourceId: page.id,
    previousStatus: "verified", previousSettings: { customDomain: page.customDomain! },
  }));
  if (rows.length) await tx.insert(trialSuspensions).values(rows).onConflictDoNothing();
}

/**
 * Brings one organization within the Free plan: the oldest uptime monitors and the oldest published status page keep
 * running (slowed where needed), the rest is paused or archived and recorded in trial_suspensions, so upgrading
 * restores it. The caller holds the organization row lock. Idempotent. The rows are locked while they are read, so an
 * edit by the owner at the same moment is either seen here or waits, and is never overwritten from an older copy.
 */
export async function applyFreePlan(tx: Writer, organizationId: string, now: Date) {
  const limits = await getFreeLimits(tx);
  const active = await tx.select({
    id: monitors.id, status: monitors.status, scheduledJobId: monitors.scheduledJobId,
    eligible: sql<boolean>`(NOT ${isBrowserMonitor} AND ${notInDeletedProject(monitors.projectId)})`,
  }).from(monitors).where(activeMonitor(organizationId)).orderBy(asc(monitors.createdAt), asc(monitors.id)).for("update");
  const kept = active.filter((row) => row.eligible).slice(0, limits.maxMonitors);
  const keptIds = new Set(kept.map((row) => row.id));
  const running = active.filter((row) => !keptIds.has(row.id));

  const pages = await tx.select({
    id: statusPages.id, eligible: sql<boolean>`${notInDeletedProject(statusPages.projectId)}`,
  }).from(statusPages).where(livePage(organizationId)).orderBy(asc(statusPages.createdAt), asc(statusPages.id)).for("update");
  const keptPages = pages.filter((page) => page.eligible).slice(0, limits.maxStatusPages);
  const published = pages.filter((page) => !keptPages.includes(page));

  const suspensions = [
    ...running.map((row) => ({ organizationId, resourceType: "monitor" as const, resourceId: row.id, previousStatus: row.status as string })),
    ...published.map((page) => ({ organizationId, resourceType: "status_page" as const, resourceId: page.id, previousStatus: "published" })),
  ];
  if (suspensions.length) await tx.insert(trialSuspensions).values(suspensions).onConflictDoNothing();
  if (running.length) await tx.update(monitors).set({ status: "paused", updatedAt: now }).where(inArray(monitors.id, running.map((row) => row.id)));
  if (published.length) await tx.update(statusPages).set({ status: "archived", updatedAt: now }).where(inArray(statusPages.id, published.map((page) => page.id)));
  const slowed = await slowMonitorsToFree(tx, organizationId, [...keptIds], limits.minCheckIntervalMinutes);
  await detachCustomDomains(tx, organizationId, keptPages.map((page) => page.id));
  return { running, published, slowed: slowed.map((row) => row.id) };
}

/** Puts back intervals, locations and custom domains that Free changed, unless the owner changed them since. */
export async function restoreFreePlanChanges(
  tx: Pick<typeof db, "update">,
  rows: Array<Pick<typeof trialSuspensions.$inferSelect, "resourceType" | "resourceId" | "previousSettings">>,
  minMinutes: number,
): Promise<string[]> {
  const rescheduled: string[] = [];
  for (const { resourceType, resourceId, previousSettings: previous } of rows) {
    if (!previous) continue;
    if (resourceType === "monitor_settings") {
      if (previous.frequencyMinutes) {
        const [row] = await tx.update(monitors).set({ frequencyMinutes: previous.frequencyMinutes, updatedAt: new Date() })
          .where(and(eq(monitors.id, resourceId), eq(monitors.frequencyMinutes, minMinutes), liveMonitor())).returning({ id: monitors.id });
        if (row) rescheduled.push(row.id);
      }
      if (previous.locations) {
        const [row] = await tx.update(monitors).set({
          config: sql`jsonb_set(${monitors.config}, '{locationConfig,locations}', ${JSON.stringify(previous.locations)}::jsonb)`, updatedAt: new Date(),
        }).where(and(eq(monitors.id, resourceId), sql`${configuredLocations} = ${JSON.stringify(previous.locations.slice(0, FREE_MAX_LOCATIONS))}::jsonb`, liveMonitor()))
          .returning({ id: monitors.id });
        if (row) rescheduled.push(row.id);
      }
    }
    if (resourceType === "status_page_domain" && previous.customDomain) {
      // A page that lost the domain meanwhile no longer has it here. No last check: the reconciler looks at it on its next run.
      await tx.update(statusPages).set({ customDomainVerified: true, customDomainLastCheckedAt: null }).where(and(
        eq(statusPages.id, resourceId), eq(statusPages.customDomain, previous.customDomain), eq(statusPages.customDomainVerified, false)));
    }
  }
  return [...new Set(rescheduled)];
}

/** SQL twin of `hasNoSubscription`. */
export const noSubscriptionInForce = (now: Date) => or(
  eq(organization.subscriptionStatus, "none"),
  // A canceled subscription with no end date has no access (hasPaidAccess), so it lapses too.
  and(eq(organization.subscriptionStatus, "canceled"), or(isNull(organization.subscriptionEndsAt), sql`${organization.subscriptionEndsAt} <= ${now.toISOString()}::timestamptz`)),
);

const PAUSED_NAMES = 5;
/**
 * Monitors a paid organization still has paused, oldest first. The ones a plan end paused are left out: they are
 * restored right after payment, possibly a moment after the page asking for this has loaded.
 */
export async function stillPausedMonitors(organizationId: string, database: Reader = db): Promise<{ count: number; names: string[] }> {
  const rows = await database.select({ name: monitors.name, count: sql<number>`count(*) OVER ()` }).from(monitors).where(and(
    eq(monitors.organizationId, organizationId), eq(monitors.status, "paused"), liveMonitor(), notInDeletedProject(monitors.projectId),
    sql`NOT EXISTS (SELECT 1 FROM ${trialSuspensions} WHERE ${trialSuspensions.organizationId} = ${monitors.organizationId}
      AND ${trialSuspensions.resourceType} = 'monitor' AND ${trialSuspensions.resourceId} = ${monitors.id})`,
  )).orderBy(asc(monitors.createdAt)).limit(PAUSED_NAMES);
  return { count: Number(rows[0]?.count ?? 0), names: rows.map((row) => row.name) };
}
