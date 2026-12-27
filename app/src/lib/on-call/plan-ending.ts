import { and, asc, eq, gt, inArray, isNull, lte, not, or, sql } from "drizzle-orm";

import { member, onCallScheduleMembers, onCallSchedules, organization, user } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { emailAppUrl } from "@/emails/base-layout";
import { renderOnCallEndingEmail, renderOnCallNoticeEmail, type RenderedEmail } from "@/lib/email-renderer";
import { EmailService } from "@/lib/email-service";
import { isPolarEnabled } from "@/lib/feature-flags";
import { trialSubscribeUrl } from "@/lib/execution/trial-reminder-delivery";
import { db } from "@/utils/db";

import { organizationHasOnCall } from "./plan";

const NOTICE_MS = 7 * 86_400_000;
const BATCH = 50;

type Org = { id: string; name: string };
type Told = Partial<Pick<typeof organization.$inferInsert, "onCallEndingNotifiedFor" | "onCallEndedNotifiedAt" | "onCallCallsUsedNotifiedAt">>;

const usesOnCall = sql`EXISTS (SELECT 1 FROM escalation_policies ep JOIN projects p ON p.id = ep.project_id AND p.status <> 'deleted' WHERE ep.organization_id = ${organization.id})`;

/** Emails who manages each organization, then records it: a failed send is tried again on the next run. Returns how many went out. */
async function tell<T extends Org>(due: T[], now: Date, admins: "too" | "instead", content: (org: T) => Promise<RenderedEmail>, told: (org: T) => Told): Promise<number> {
  let sent = 0;
  for (const org of due) {
    try {
      const people = await db.select({ email: user.email, role: member.role }).from(member).innerJoin(user, eq(user.id, member.userId)).where(and(
        eq(member.organizationId, org.id), inArray(member.role, ["org_owner", "org_admin"]), eq(user.emailVerified, true),
        or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
      ));
      const owners = people.filter((person) => person.role === "org_owner");
      const recipients = [...new Set((admins === "instead" && owners.length ? owners : people).map((person) => person.email))];
      if (recipients.length) {
        const result = await EmailService.getInstance().sendEmailToMultiple({ recipients, ...(await content(org)) });
        const done = result.sentCount > 0 || result.failedAddresses.length === 0 || result.maybeDelivered === true;
        // Every other email would fail too.
        if (!done && result.serverFailed) return sent;
        if (!done) continue;
        sent += 1;
      }
      await db.update(organization).set(told(org)).where(eq(organization.id, org.id));
    } catch (error) {
      // One organization's failure must not hold up everyone else's email.
      console.error(`On-call plan email for org ${org.id} failed:`, error instanceof Error ? error.name : "unknown error");
    }
  }
  return sent;
}

/**
 * Tells the owners (the admins when no owner has a verified address) up to 7 days before a cancelled plan ends that paging
 * ends with it. Once per end date, so someone who subscribes and cancels again is told again.
 */
export async function warnOnCallEnding(now = new Date()): Promise<number> {
  if (!isPolarEnabled()) return 0;
  const due = await db.select({ id: organization.id, name: organization.name, endsAt: organization.subscriptionEndsAt }).from(organization).where(and(
    eq(organization.subscriptionStatus, "canceled"),
    inArray(organization.subscriptionPlan, ["plus", "pro"]),
    gt(organization.subscriptionEndsAt, now),
    lte(organization.subscriptionEndsAt, new Date(now.getTime() + NOTICE_MS)),
    sql`${organization.onCallEndingNotifiedFor} IS DISTINCT FROM ${organization.subscriptionEndsAt}`,
    usesOnCall,
    notInPendingOrganization(organization.id),
  )).orderBy(organization.subscriptionEndsAt).limit(BATCH);
  return tell(due, now, "instead", (org) => renderOnCallEndingEmail({ organizationName: org.name, endsAt: org.endsAt, plansUrl: trialSubscribeUrl() }), (org) => ({ onCallEndingNotifiedFor: org.endsAt }));
}

/** Tells owners and admins once that on-call stopped with the plan or trial, and who was on the schedules. Again only after a plan that ended again. */
export async function tellOnCallEnded(now = new Date()): Promise<number> {
  if (!isPolarEnabled()) return 0;
  await db.update(organization).set({ onCallEndedNotifiedAt: null }).where(and(sql`${organization.onCallEndedNotifiedAt} IS NOT NULL`, organizationHasOnCall(organization.id)));
  const due = await db.select({ id: organization.id, name: organization.name }).from(organization)
    .where(and(isNull(organization.onCallEndedNotifiedAt), not(organizationHasOnCall(organization.id)), usesOnCall, notInPendingOrganization(organization.id)))
    // In no order, so addresses that always fail cannot hold up everyone after them.
    .orderBy(sql`random()`).limit(BATCH);
  return tell(due, now, "too", async (org) => {
    const rows = await db.select({ schedule: onCallSchedules.name, id: onCallSchedules.id, person: user.name }).from(onCallSchedules)
      .innerJoin(onCallScheduleMembers, eq(onCallScheduleMembers.scheduleId, onCallSchedules.id)).innerJoin(user, eq(user.id, onCallScheduleMembers.userId))
      .where(eq(onCallSchedules.organizationId, org.id)).orderBy(asc(onCallSchedules.name), asc(onCallSchedules.id), asc(onCallScheduleMembers.position));
    const schedules = [...Map.groupBy(rows, (row) => row.id).values()].map((people) => ({ title: people[0]!.schedule, value: people.map((row) => row.person).join(", ") }));
    return renderOnCallEndingEmail({ organizationName: org.name, endsAt: null, schedules, plansUrl: trialSubscribeUrl() });
  }, () => ({ onCallEndedNotifiedAt: now }));
}

/** Tells owners and admins once a month that the phone calls of the plan are used up. Never throws: a call must not fail because of it. */
export async function tellCallsUsed(organizationId: string, now = new Date()): Promise<void> {
  try {
    // Taken before sending: several calls can be refused in the same moment.
    const claimed = await db.update(organization).set({ onCallCallsUsedNotifiedAt: now }).where(and(eq(organization.id, organizationId), notInPendingOrganization(organization.id),
      sql`coalesce(${organization.onCallCallsUsedNotifiedAt}, '-infinity') < date_trunc('month', now(), 'UTC')`)).returning({ id: organization.id, name: organization.name });
    if (!claimed.length) return;
    const sent = await tell(claimed, now, "too", (org) => renderOnCallNoticeEmail({
      title: "Phone calls for this month are used up", url: `${emailAppUrl()}/on-call`, reason: `You received this because you manage ${org.name} on Supercheck.`,
      message: `${org.name} has used all phone calls its plan includes this month. App alerts and emails still page people as before. Phone calls start again on the first of next month (UTC).`,
    }), () => ({ onCallCallsUsedNotifiedAt: now }));
    if (!sent) await db.update(organization).set({ onCallCallsUsedNotifiedAt: null }).where(eq(organization.id, organizationId));
  } catch (error) {
    console.error(`On-call email about used phone calls for org ${organizationId} failed:`, error instanceof Error ? error.name : "unknown error");
  }
}
