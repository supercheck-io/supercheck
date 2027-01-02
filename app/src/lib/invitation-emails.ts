import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lte, notExists, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { auditLogs, invitation, lifecycleEmails, member, organization, projects, user } from "@/db/schema";
import { emailAppUrl } from "@/emails/base-layout";
import { canAddMember, joinSeatColumns } from "@/lib/billing/join-seat";
import { readOrgPendingOn } from "@/lib/deletion/org-state";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { renderMembersJoinedEmail, renderOrganizationInvitationEmail, type RenderedEmail } from "@/lib/email-renderer";
import { EmailService, isEmailConfigured } from "@/lib/email-service";
import { claimLifecycleEmail, MAX_ATTEMPTS, recordLifecycleOutcome, type SendResult } from "@/lib/execution/lifecycle-emails";
import { invitedProjectIds } from "@/lib/invitation-project-info";
import { hasOnCall } from "@/lib/on-call/plan";
import { isUuid } from "@/lib/uuid";
import { isSreEnabled } from "@/sre/lib/feature-gates";
import { db } from "@/utils/db";

/**
 * The emails that follow an invitation: one reminder before it expires, and one note to the inviter when people join.
 * Each is claimed in lifecycle_emails (on the inviter's account) before it is sent, so it goes out at most once.
 * An invitation's id is its link, and it is part of `kind`: log neither, and no database error message.
 */

const HOUR_MS = 3_600_000;
const BATCH_SIZE = 50;
/** Time left when the reminder goes out. One missed for a whole day is not made up. */
const REMINDER_LEFT = { from: 24 * HOUR_MS, to: 48 * HOUR_MS };
/** After the first person joins, others get this long to be in the same email. */
const JOINED_WAIT_MS = HOUR_MS / 2;
const JOINED_MAX_AGE_MS = 24 * HOUR_MS;

export type InvitationEmailCounts = { sent: number; skipped: number; failed: number; unknown: number };

type Reader = Pick<typeof db, "select">;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Claimed = { ids: string[]; to: string; render: () => Promise<RenderedEmail> };

/** The inviter can still invite people here, as accepting requires. Joins `member` and `user` are the inviter's. */
const inviterStillAllowed = (now: Date) => and(
  inArray(member.role, ["org_owner", "org_admin"]),
  or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
  notInPendingOrganization(invitation.organizationId),
);

const notSentYet = (database: Reader, kind: SQL<string>) => notExists(
  database.select({ one: sql`1` }).from(lifecycleEmails).where(and(
    eq(lifecycleEmails.userId, invitation.inviterId),
    eq(lifecycleEmails.organizationId, invitation.organizationId),
    eq(lifecycleEmails.kind, kind),
    sql`NOT (${lifecycleEmails.status} = 'failed' AND ${lifecycleEmails.attempts} < ${MAX_ATTEMPTS})`,
  )),
);

/** Claims and sends one email at a time; stops when the mail server fails. */
async function sendEach<T>(label: string, due: T[], claim: (tx: Transaction, item: T) => Promise<Claimed | null>, now?: Date) {
  const counts: InvitationEmailCounts = { sent: 0, skipped: 0, failed: 0, unknown: 0 };
  for (const item of due) {
    // Outside the try, so the run also stops when recording the failure fails.
    let serverFailed = false;
    try {
      const claimed = await db.transaction((tx) => claim(tx, item));
      if (!claimed) continue;
      // A render error happens before anything is sent, so it is safe to try again.
      const content = await claimed.render().catch(() => null);
      const result: SendResult = content
        ? await EmailService.getInstance().sendEmail({ to: claimed.to, ...content }).catch(() => ({ success: false }))
        : { success: false, notDelivered: true };
      serverFailed = result.serverFailed === true;
      counts[await recordLifecycleOutcome(db, claimed.ids, result, now ?? new Date())] += 1;
      if (counts.sent + counts.skipped + counts.failed + counts.unknown >= BATCH_SIZE) break;
    } catch (error) {
      console.error(`[INVITATION_EMAILS] One ${label} failed:`, error instanceof Error ? error.name : "unknown error");
    }
    if (serverFailed) {
      console.error("[INVITATION_EMAILS] The mail server failed; stopped until the next run");
      break;
    }
  }
  if (due.length > 0) console.log(`[INVITATION_EMAILS] ${label} ${JSON.stringify(counts)}`);
  return counts;
}

// The expiry date is part of the key: an invitation sent again after it expired gets a new reminder.
const reminderKind = sql<string>`'inviteReminder:' || ${invitation.id}::text || ':' || floor(extract(epoch from ${invitation.expiresAt}) * 1000)::bigint::text`;

/** Open invitations due for a reminder that could still be accepted; read to pick them and again under the claim. */
function dueReminders(database: Reader, now: Date, only?: string) {
  const one = { one: sql`1` };
  const invitee = alias(user, "invitee");
  const inviteeMember = alias(member, "invitee_member");
  return database
    .select({
      id: invitation.id, organizationId: invitation.organizationId, email: invitation.email, role: invitation.role,
      expiresAt: invitation.expiresAt, selectedProjects: invitation.selectedProjects, organizationName: organization.name,
      inviterId: invitation.inviterId, inviterName: user.name, inviterEmail: user.email, kind: reminderKind,
    })
    .from(invitation)
    .innerJoin(organization, eq(organization.id, invitation.organizationId))
    .innerJoin(user, eq(user.id, invitation.inviterId))
    .innerJoin(member, and(eq(member.organizationId, invitation.organizationId), eq(member.userId, invitation.inviterId)))
    .where(and(
      only ? eq(invitation.id, only) : undefined,
      eq(invitation.status, "pending"),
      gt(invitation.expiresAt, new Date(now.getTime() + REMINDER_LEFT.from)),
      lte(invitation.expiresAt, new Date(now.getTime() + REMINDER_LEFT.to)),
      inviterStillAllowed(now),
      // A project role cannot join once all its projects are deleted. (The list can be JSON or JSON text.)
      or(
        isNull(invitation.role),
        notInArray(invitation.role, ["project_admin", "project_editor"]),
        exists(database.select(one).from(projects).where(and(
          eq(projects.organizationId, invitation.organizationId),
          eq(projects.status, "active"),
          sql`position(${projects.id}::text in lower(${invitation.selectedProjects}::text)) > 0`,
        ))),
      ),
      // Already a member, or a platform administrator, who can never be one.
      notExists(database.select(one).from(invitee)
        .leftJoin(inviteeMember, and(eq(inviteeMember.userId, invitee.id), eq(inviteeMember.organizationId, invitation.organizationId)))
        .where(and(sql`lower(${invitee.email}) = lower(${invitation.email})`, or(eq(invitee.role, "super_admin"), isNotNull(inviteeMember.id))))),
      notSentYet(database, reminderKind),
      // Sent again by hand in the last day: that email was the reminder.
      notExists(database.select(one).from(auditLogs).where(and(
        eq(auditLogs.organizationId, invitation.organizationId),
        eq(auditLogs.action, "invitation_resent"),
        gt(auditLogs.createdAt, new Date(now.getTime() - 24 * HOUR_MS)),
        sql`${auditLogs.details}->>'resourceId' = ${invitation.id}::text`,
      ))),
    ))
    .orderBy(asc(invitation.expiresAt));
}

async function claimReminder(tx: Transaction, due: { id: string; organizationId: string; inviterId: string }, now: Date): Promise<Claimed | null> {
  // Organization, inviter, invitation: the order accepting and deleting an account take them in, so none can deadlock.
  await readOrgPendingOn(tx, due.organizationId, "share");
  await tx.select({ id: user.id }).from(user).where(eq(user.id, due.inviterId)).for("key share");
  await tx.select({ id: invitation.id }).from(invitation).where(eq(invitation.id, due.id)).for("update");
  // Read after the locks, so an answer, a cancellation or another run that finished first is seen.
  const [current] = await dueReminders(tx, now, due.id);
  if (!current) return null;
  const [org] = await tx.select(joinSeatColumns).from(organization).where(eq(organization.id, current.organizationId));
  if (!(await canAddMember(tx, org))) return null;
  const projectIds = invitedProjectIds(current.selectedProjects).filter(isUuid);
  const names = projectIds.length
    ? await tx.select({ name: projects.name }).from(projects)
        .where(and(inArray(projects.id, projectIds), eq(projects.organizationId, current.organizationId), eq(projects.status, "active")))
    : [];
  const id = await claimLifecycleEmail(tx, { userId: current.inviterId, organizationId: current.organizationId, kind: current.kind }, now);
  if (!id) return null;
  const onCall = isSreEnabled() && (await hasOnCall(current.organizationId, tx));
  return {
    ids: [id],
    to: current.email,
    render: () => renderOrganizationInvitationEmail({
      inviteUrl: `${emailAppUrl()}/invite/${current.id}`,
      organizationName: current.organizationName,
      role: current.role ?? "project_viewer",
      projectNames: names.map((project) => project.name),
      inviterName: current.inviterName,
      inviterEmail: current.inviterEmail,
      expiresAt: current.expiresAt,
      onCall,
      reminder: true,
    }),
  };
}

/** Reminds people whose open invitation expires in one to two days. Null without mail settings. */
export async function sendInvitationReminders(options: { now?: Date } = {}): Promise<InvitationEmailCounts | null> {
  if (!isEmailConfigured()) return null;
  const due = await dueReminders(db, options.now ?? new Date());
  return sendEach("reminder", due, (tx, item) => claimReminder(tx, item, options.now ?? new Date()), options.now);
}

const joinedKind = sql<string>`'memberJoined:' || ${invitation.id}::text`;
const joiner = alias(user, "joiner");
const joinerMember = alias(member, "joiner_member");

// Cast this side, so the primary key is used; the CASE keeps a malformed value from raising an error.
const joinedInvitationId = sql`CASE WHEN ${auditLogs.details}->>'invitationId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN (${auditLogs.details}->>'invitationId')::uuid END`;

type Group = { inviterId: string; organizationId: string };

/** People who accepted an invitation lately, are still members, and whose inviter has not been told. */
const unannouncedJoins = (database: Reader, now: Date, only?: Group) => database
  .select({
    kind: joinedKind, inviterId: invitation.inviterId, inviterEmail: user.email, organizationId: invitation.organizationId,
    organizationName: organization.name, joinerId: joiner.id, name: joiner.name, email: joiner.email, role: joinerMember.role, joinedAt: auditLogs.createdAt,
  })
  .from(auditLogs)
  .innerJoin(invitation, and(eq(invitation.id, joinedInvitationId), eq(invitation.organizationId, auditLogs.organizationId)))
  .innerJoin(organization, eq(organization.id, invitation.organizationId))
  .innerJoin(user, eq(user.id, invitation.inviterId))
  .innerJoin(member, and(eq(member.organizationId, invitation.organizationId), eq(member.userId, invitation.inviterId)))
  .innerJoin(joiner, eq(joiner.id, auditLogs.userId))
  .innerJoin(joinerMember, and(eq(joinerMember.organizationId, invitation.organizationId), eq(joinerMember.userId, joiner.id)))
  .where(and(
    only ? and(eq(invitation.inviterId, only.inviterId), eq(invitation.organizationId, only.organizationId)) : undefined,
    eq(auditLogs.action, "member_joined"),
    gt(auditLogs.createdAt, new Date(now.getTime() - JOINED_MAX_AGE_MS)),
    eq(invitation.status, "accepted"),
    inviterStillAllowed(now),
    notSentYet(database, joinedKind),
  ))
  .orderBy(asc(auditLogs.createdAt));

async function claimJoined(tx: Transaction, due: Group, now: Date): Promise<Claimed | null> {
  // One run at a time per inviter, so two runs cannot split one group into two emails.
  await tx.select({ id: user.id }).from(user).where(eq(user.id, due.inviterId)).for("no key update");
  const people = await unannouncedJoins(tx, now, due);
  const ids: string[] = [];
  for (const { kind } of people) {
    const id = await claimLifecycleEmail(tx, { userId: due.inviterId, organizationId: due.organizationId, kind }, now);
    if (id) ids.push(id);
  }
  if (ids.length === 0) return null;
  return {
    ids,
    to: people[0].inviterEmail,
    render: () => renderMembersJoinedEmail({
      organizationName: people[0].organizationName,
      // Someone who joined, left and joined again is one person.
      members: [...new Map(people.map((person) => [person.joinerId, person])).values()],
      membersUrl: `${emailAppUrl()}/switch-organization?org=${due.organizationId}&tab=members`,
    }),
  };
}

/** Tells inviters who joined, in one email per organization for people joining close together. Null without mail settings. */
export async function sendJoinedNotes(options: { now?: Date } = {}): Promise<InvitationEmailCounts | null> {
  if (!isEmailConfigured()) return null;
  const now = options.now ?? new Date();
  // Oldest first, so each group is due once its first join is old enough.
  const groups = new Map<string, Group>();
  for (const { inviterId, organizationId, joinedAt } of await unannouncedJoins(db, now)) {
    if (joinedAt && joinedAt.getTime() <= now.getTime() - JOINED_WAIT_MS) groups.set(`${inviterId}:${organizationId}`, { inviterId, organizationId });
  }
  return sendEach("joined note", [...groups.values()], (tx, item) => claimJoined(tx, item, options.now ?? new Date()), options.now);
}
