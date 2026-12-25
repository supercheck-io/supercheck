import { and, asc, eq, exists, gt, gte, inArray, isNull, lt, lte, ne, notExists, or, sql } from "drizzle-orm";
import { alias, type PgUpdateSetSource } from "drizzle-orm/pg-core";
import { emailOptOuts, executionEntitlements, jobs, lifecycleEmails, member, monitors, organization, statusPages, tests, user } from "@/db/schema";
import { emailAppUrl } from "@/emails/base-layout";
import type { SetupNudgeKind } from "@/emails";
import { liveJob, liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { renderSetupNudgeEmail } from "@/lib/email-renderer";
import { EmailService, isEmailConfigured } from "@/lib/email-service";
import { lifecycleNudgesStartAt } from "@/lib/feature-flags";
import { signEmailOptOutToken } from "@/lib/subscriber-tokens";
import { db } from "@/utils/db";
import { SUPPORT_REPLY_TO } from "./trial-reminder-delivery";

/**
 * The two reminders for a trial with nothing set up (see emails/README.md). Each is claimed in lifecycle_emails
 * before it is sent, so it goes out at most once; a claim that never recorded an outcome is not sent again.
 */

const DAY_MS = 86_400_000;
const BATCH_SIZE = 50;
const MAX_ATTEMPTS = 3;
/** Age of the trial, both ends included. */
const WINDOWS: Record<SetupNudgeKind, { from: number; to: number }> = {
  setupNudge: { from: 2 * DAY_MS, to: 4 * DAY_MS },
  setupQuestion: { from: 7 * DAY_MS, to: 10 * DAY_MS },
};
const QUESTION_GAP_MS = 3 * DAY_MS;

export type SetupNudgeCounts = Record<SetupNudgeKind, { sent: number; skipped: number; failed: number; unknown: number }>;

type Database = Pick<typeof db, "select" | "update" | "transaction">;

/** Everything that must hold to send `kind`, used to pick candidates and again under the claim. */
function eligibility(database: Pick<typeof db, "select">, kind: SetupNudgeKind, now: Date, start: Date) {
  const { from, to } = WINDOWS[kind];
  const one = { one: sql`1` };
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const membership = alias(member, "membership");
  const theirs = database.select({ id: membership.organizationId }).from(membership).where(eq(membership.userId, user.id));
  return and(
    gt(executionEntitlements.trialStartedAt, start),
    lte(executionEntitlements.trialStartedAt, new Date(now.getTime() - from)),
    gte(executionEntitlements.trialStartedAt, new Date(now.getTime() - to)),
    gt(executionEntitlements.expiresAt, now),
    notInPendingOrganization(executionEntitlements.organizationId),
    // Never paid. A billing customer alone means nothing: every signup gets one.
    isNull(organization.subscriptionId),
    isNull(organization.subscriptionPlan),
    or(isNull(organization.subscriptionStatus), eq(organization.subscriptionStatus, "none")),
    sql`jsonb_array_length(${organization.polarRetiredSubscriptionIds}) = 0`,
    eq(user.emailVerified, true),
    or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
    or(isNull(user.role), ne(user.role, "super_admin")),
    notExists(database.select(one).from(emailOptOuts).where(eq(emailOptOuts.userId, user.id))),
    // Nothing set up, in this organization or another one they belong to: someone already using Supercheck needs no reminder.
    notExists(database.select(one).from(monitors).where(and(inArray(monitors.organizationId, theirs), liveMonitor()))),
    notExists(database.select(one).from(tests).where(inArray(tests.organizationId, theirs))),
    notExists(database.select(one).from(jobs).where(and(inArray(jobs.organizationId, theirs), liveJob()))),
    notExists(database.select(one).from(statusPages).where(inArray(statusPages.organizationId, theirs))),
    // Once per person; only a failed send of this organization's email is tried again.
    notExists(database.select(one).from(lifecycleEmails).where(and(
      eq(lifecycleEmails.userId, user.id),
      eq(lifecycleEmails.kind, kind),
      sql`NOT (${lifecycleEmails.organizationId} = ${organization.id} AND ${lifecycleEmails.status} = 'failed' AND ${lifecycleEmails.attempts} < ${MAX_ATTEMPTS})`,
    ))),
    // At most one lifecycle email per person per day, counting the trial emails.
    notExists(database.select(one).from(lifecycleEmails).where(and(
      eq(lifecycleEmails.userId, user.id),
      inArray(lifecycleEmails.status, ["claimed", "sent"]),
      gt(lifecycleEmails.claimedAt, dayAgo),
    ))),
    sql`NOT EXISTS (SELECT 1 FROM execution_entitlements e JOIN member m ON m.organization_id = e.organization_id
      WHERE m.user_id = ${user.id} AND m.role IN ('org_owner', 'org_admin')
      AND GREATEST(e.welcome_notified_at, e.day3_tip_notified_at, e.ending_notified_at, e.ended_notified_at,
        e.browser_half_notified_at, e.browser_full_notified_at) > ${dayAgo.toISOString()}::timestamptz)`,
    kind === "setupQuestion"
      ? exists(database.select(one).from(lifecycleEmails).where(and(
          eq(lifecycleEmails.userId, user.id),
          eq(lifecycleEmails.organizationId, organization.id),
          eq(lifecycleEmails.kind, "setupNudge"),
          eq(lifecycleEmails.status, "sent"),
          lte(lifecycleEmails.sentAt, new Date(now.getTime() - QUESTION_GAP_MS)),
        )))
      : undefined,
  );
}

const candidates = (database: Pick<typeof db, "select">) =>
  database
    .select({ userId: user.id, email: user.email, organizationId: organization.id, organizationName: organization.name })
    .from(executionEntitlements)
    .innerJoin(organization, eq(organization.id, executionEntitlements.organizationId))
    .innerJoin(member, and(eq(member.organizationId, organization.id), eq(member.role, "org_owner")))
    .innerJoin(user, eq(user.id, member.userId));

/** Claims one email after re-checking the account; null when it no longer qualifies or another run has it. */
function claim(database: Database, kind: SetupNudgeKind, userId: string, organizationId: string, now: Date, start: Date) {
  return database.transaction(async (tx) => {
    // Serializes claims for one person, so two organizations or two runs cannot both pass the daily limit.
    await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("no key update");
    const [current] = await candidates(tx)
      .where(and(eligibility(tx, kind, now, start), eq(user.id, userId), eq(organization.id, organizationId)));
    if (!current) return null;
    const [row] = await tx
      .insert(lifecycleEmails)
      .values({ userId, organizationId, kind, status: "claimed", claimedAt: now })
      .onConflictDoUpdate({
        target: [lifecycleEmails.userId, lifecycleEmails.organizationId, lifecycleEmails.kind],
        set: { status: "claimed", reason: null, claimedAt: now, attempts: sql`${lifecycleEmails.attempts} + 1` },
        setWhere: and(eq(lifecycleEmails.status, "failed"), lt(lifecycleEmails.attempts, MAX_ATTEMPTS)),
      })
      .returning({ id: lifecycleEmails.id });
    return row ? { ...current, id: row.id } : null;
  });
}

async function deliver(kind: SetupNudgeKind, to: { userId: string; email: string; organizationName: string }) {
  const appUrl = emailAppUrl();
  const token = signEmailOptOutToken(to.userId);
  const content = await renderSetupNudgeEmail({
    organizationName: to.organizationName,
    kind,
    setupUrl: `${appUrl}/setup`,
    unsubscribeUrl: `${appUrl}/email/unsubscribe/${token}`,
  });
  return EmailService.getInstance().sendEmail({
    to: to.email,
    subject: content.subject,
    text: content.text,
    html: content.html,
    headers: {
      "List-Unsubscribe": `<${appUrl}/api/email/unsubscribe/${token}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    replyTo: SUPPORT_REPLY_TO,
  });
}

/** Sends the due reminders. Off (and without touching the database) unless Cloud has a start date. */
export async function sendSetupNudges(options: { now?: Date; database?: Database } = {}): Promise<SetupNudgeCounts | null> {
  const start = lifecycleNudgesStartAt();
  if (!start) return null;
  // Checked before claiming, so a missing setting does not use up an email's attempts.
  if (!isEmailConfigured() || !process.env.SECRET_ENCRYPTION_KEY) {
    console.error("[SETUP_NUDGES] Email or SECRET_ENCRYPTION_KEY is not configured; no setup reminder was sent");
    return null;
  }
  const now = options.now ?? new Date();
  const database = options.database ?? db;
  const counts: SetupNudgeCounts = {
    setupNudge: { sent: 0, skipped: 0, failed: 0, unknown: 0 },
    setupQuestion: { sent: 0, skipped: 0, failed: 0, unknown: 0 },
  };

  for (const kind of ["setupNudge", "setupQuestion"] as const) {
    const due = await candidates(database)
      .where(eligibility(database, kind, now, start))
      // Soonest to leave the window first.
      .orderBy(asc(executionEntitlements.trialStartedAt))
      .limit(BATCH_SIZE);
    for (const { userId, organizationId } of due) {
      let serverFailed = false;
      try {
        const claimed = await claim(database, kind, userId, organizationId, options.now ?? new Date(), start);
        if (!claimed) continue;
        // A render or signing error happens before anything is sent, so it is safe to try again.
        const result = await deliver(kind, claimed).catch(() => ({ success: false, skipped: false, notDelivered: true, serverFailed: false }));
        serverFailed = result.serverFailed === true;
        const record = (values: PgUpdateSetSource<typeof lifecycleEmails>) =>
          database.update(lifecycleEmails).set(values).where(eq(lifecycleEmails.id, claimed.id));
        if (result.skipped) {
          await record({ status: "skipped", reason: "undeliverable address" });
          counts[kind].skipped += 1;
        } else if (result.success) {
          await record({ status: "sent", sentAt: options.now ?? new Date() });
          counts[kind].sent += 1;
        } else if (result.notDelivered) {
          // An outage is not this address's fault, so it does not use up one of its attempts.
          await record({ status: "failed", reason: "not delivered", ...(serverFailed ? { attempts: sql`${lifecycleEmails.attempts} - 1` } : {}) });
          counts[kind].failed += 1;
        } else {
          // It may have gone out: stays claimed, so it is never sent again.
          await record({ reason: "outcome unknown" });
          counts[kind].unknown += 1;
        }
      } catch (error) {
        console.error(`[SETUP_NUDGES] ${kind} for organization ${organizationId} failed:`, error instanceof Error ? error.name : "unknown error");
      }
      if (serverFailed) {
        // The next one would only fail too, or be lost to an unknown outcome.
        console.error(`[SETUP_NUDGES] The mail server failed; stopped until the next run ${JSON.stringify(counts)}`);
        return counts;
      }
    }
  }
  console.log(`[SETUP_NUDGES] ${JSON.stringify(counts)}`);
  return counts;
}
