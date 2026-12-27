import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { member, organization, user } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { renderOnCallEndingEmail } from "@/lib/email-renderer";
import { EmailService } from "@/lib/email-service";
import { isPolarEnabled } from "@/lib/feature-flags";
import { trialSubscribeUrl } from "@/lib/execution/trial-reminder-delivery";
import { db } from "@/utils/db";

const NOTICE_MS = 7 * 86_400_000;

/**
 * Tells the owners up to 7 days before a cancelled plan ends that paging ends with it. Once per end date, so someone who
 * subscribes and cancels again is told again. Marked after the send: a failed one is tried again on the next run.
 */
export async function warnOnCallEnding(now = new Date()): Promise<number> {
  if (!isPolarEnabled()) return 0;
  const due = await db.select({ id: organization.id, name: organization.name, endsAt: organization.subscriptionEndsAt }).from(organization).where(and(
    eq(organization.subscriptionStatus, "canceled"),
    inArray(organization.subscriptionPlan, ["plus", "pro"]),
    gt(organization.subscriptionEndsAt, now),
    lte(organization.subscriptionEndsAt, new Date(now.getTime() + NOTICE_MS)),
    sql`${organization.onCallEndingNotifiedFor} IS DISTINCT FROM ${organization.subscriptionEndsAt}`,
    sql`EXISTS (SELECT 1 FROM escalation_policies ep JOIN projects p ON p.id = ep.project_id AND p.status <> 'deleted' WHERE ep.organization_id = ${organization.id})`,
    notInPendingOrganization(organization.id),
  )).orderBy(organization.subscriptionEndsAt).limit(50);

  let sent = 0;
  for (const org of due) {
    try {
      const people = await db.select({ email: user.email, role: member.role }).from(member).innerJoin(user, eq(user.id, member.userId)).where(and(
        eq(member.organizationId, org.id), inArray(member.role, ["org_owner", "org_admin"]), eq(user.emailVerified, true),
        or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
      ));
      // Owners first; when none has a verified address, the admins hear about it instead.
      const owners = people.filter((person) => person.role === "org_owner");
      const recipients = [...new Set((owners.length ? owners : people).map((person) => person.email))];
      if (recipients.length) {
        const email = await renderOnCallEndingEmail({ organizationName: org.name, endsAt: org.endsAt!, plansUrl: trialSubscribeUrl() });
        const result = await EmailService.getInstance().sendEmailToMultiple({ recipients, ...email });
        const done = result.sentCount > 0 || result.failedAddresses.length === 0 || result.maybeDelivered === true;
        // Every other email would fail too.
        if (!done && result.serverFailed) return sent;
        if (!done) continue;
        sent += 1;
      }
      await db.update(organization).set({ onCallEndingNotifiedFor: org.endsAt }).where(eq(organization.id, org.id));
    } catch (error) {
      // One organization's failure must not hold up everyone else's warning.
      console.error(`On-call ending email for org ${org.id} failed:`, error instanceof Error ? error.name : "unknown error");
    }
  }
  return sent;
}
