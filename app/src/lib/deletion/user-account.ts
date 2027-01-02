import { and, asc, eq, sql } from "drizzle-orm";

import {
  apikey, auditLogs, incidentTemplates, incidentUpdates, incidents, jobs, member, monitors, notificationProviders, notifications,
  organization, postmortems, projectVariables, reports, session, statusPages, tags, tests, user, verification,
} from "@/db/schema";
import { OrganizationMembershipChangedError, requestOrganizationDeletion, soleMemberOrganizations } from "@/lib/deletion/organization";
import { readOrgPendingOn } from "@/lib/deletion/org-state";
import { leaveSchedules } from "@/lib/on-call/shift-changes";
import { pruneAvatars } from "@/lib/user-avatar";
import { db } from "@/utils/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SoleMemberOrganization = Awaited<ReturnType<typeof soleMemberOrganizations>>[number];
type RequestedDeletion = NonNullable<Awaited<ReturnType<typeof requestOrganizationDeletion>>>;

class OrganizationCancelledDuringUserDeletionError extends Error {
  constructor() { super("An organization deletion was cancelled while the user was being deleted; nothing was deleted"); }
}

class SoleOwnerDuringUserDeletionError extends Error {
  constructor(readonly organization: { id: string; name: string }) { super("The user became the only owner of an organization with other members; nothing was deleted"); }
}

class LeftAloneDuringUserDeletionError extends Error {
  constructor() { super("The user became the only member of an organization; nothing was deleted"); }
}

/** An organization with other members that this user is the only owner of: deleting the user would leave nobody to manage it. */
export async function soleOwnedOrganization(userId: string, executor: Pick<typeof db, "select"> = db): Promise<{ id: string; name: string } | null> {
  const [row] = await executor
    .select({ id: organization.id, name: organization.name })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(
      eq(member.userId, userId),
      eq(member.role, "org_owner"),
      sql`exists (select 1 from member other where other.organization_id = ${member.organizationId} and other.user_id <> ${userId})`,
      sql`not exists (select 1 from member other where other.organization_id = ${member.organizationId} and other.role = 'org_owner' and other.user_id <> ${userId})`,
    ))
    .limit(1);
  return row ?? null;
}

export type UserDeletionResult =
  | { ok: true }
  /** The confirmed list is not the list of organizations that would go too: show it (again) and ask. */
  | { ok: false; reason: "confirm_organizations"; organizations: SoleMemberOrganization[]; changed?: { name: string; message: string } }
  | { ok: false; reason: "organization_cancelled"; message: string }
  /** An ownership transfer made them the only owner after the caller's check. */
  | { ok: false; reason: "sole_owner"; organization: { id: string; name: string } };

/**
 * Deletes a user, and first puts every organization they are the only member of into its deletion window. The caller
 * has checked who asks, and that the user is not a sole owner (soleOwnedOrganization). `deletedOrganizationIds` is
 * filled as it goes, so the caller can report it even when a later step throws.
 */
export async function deleteUserAccount(input: {
  userId: string;
  actorUserId: string;
  confirmedOrganizationIds: unknown;
  deletedOrganizationIds: string[];
  onOrganizationRequested: (org: SoleMemberOrganization, requested: RequestedDeletion) => Promise<void>;
  /** Writes the audit row in the deletion's own transaction: both commit or neither does. */
  audit: (tx: Transaction) => Promise<void>;
}): Promise<UserDeletionResult> {
  const { userId, deletedOrganizationIds } = input;
  // The exact set must be confirmed (the dialog lists it), so a stale or blind request cannot delete an organization.
  const organizations = await soleMemberOrganizations(userId);
  const confirmed = new Set(Array.isArray(input.confirmedOrganizationIds) ? input.confirmedOrganizationIds : []);
  if (organizations.length !== confirmed.size || organizations.some((org) => !confirmed.has(org.id))) {
    return { ok: false, reason: "confirm_organizations", organizations };
  }
  for (const org of organizations) {
    try {
      // Same pending-window path as every other organization deletion; the purge removes it (and its data) when due.
      const requested = await requestOrganizationDeletion({ organizationId: org.id, actorUserId: input.actorUserId, guard: { onlyMemberUserId: userId }, reason: "account_deletion" });
      if (requested) {
        deletedOrganizationIds.push(org.id);
        await input.onOrganizationRequested(org, requested);
      }
    } catch (error) {
      // Earlier organizations in this request are already pending; the user is kept.
      if (error instanceof OrganizationMembershipChangedError) {
        return { ok: false, reason: "confirm_organizations", organizations: await soleMemberOrganizations(userId), changed: { name: org.name, message: error.message } };
      }
      throw error;
    }
  }

  try {
    await db.transaction(async (tx) => {
      // One deletion of a person at a time: two share the lock on their row below, and would then wait for each other.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`user-deletion:${userId}`}))`);
      // Serialize departures from shared organizations before counting the remaining owners.
      await tx.select({ id: organization.id }).from(organization)
        .innerJoin(member, eq(member.organizationId, organization.id))
        .where(eq(member.userId, userId)).orderBy(asc(organization.id)).for("update", { of: organization });

      // 0. The organizations this request put into the pending window must still be pending. A cancel that landed meanwhile
      // (it takes the same row lock) would otherwise leave an active organization with no members and no scheduled purge.
      for (const orgId of deletedOrganizationIds) {
        if ((await readOrgPendingOn(tx, orgId, "update")) === false) throw new OrganizationCancelledDuringUserDeletionError();
      }

      // 0b. An ownership transfer can have made this user an owner since the caller's check. It locks the same member rows,
      // so once they are locked here the answer can't change before the user is gone.
      await tx.select({ id: member.id }).from(member).where(eq(member.userId, userId)).orderBy(asc(member.id)).for("update");
      // The first sign-in creates an organization under this row's lock: wait for it, so the checks below see it.
      await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("key share");
      const soleOwned = await soleOwnedOrganization(userId, tx);
      if (soleOwned) throw new SoleOwnerDuringUserDeletionError(soleOwned);
      // Or the last other member left meanwhile: that organization needs their yes too, and a deletion window of its own.
      if ((await soleMemberOrganizations(userId, tx)).some((org) => !org.alreadyPending)) throw new LeftAloneDuringUserDeletionError();

      // 1. Delete API keys (onDelete: "no action" would block user deletion)
      await tx.delete(apikey).where(eq(apikey.referenceId, userId));

      // 2. Nullify created_by_user_id references so owned resources persist
      await tx.update(tests).set({ createdByUserId: null }).where(eq(tests.createdByUserId, userId));
      await tx.update(jobs).set({ createdByUserId: null }).where(eq(jobs.createdByUserId, userId));
      await tx.update(monitors).set({ createdByUserId: null }).where(eq(monitors.createdByUserId, userId));
      await tx.update(reports).set({ createdByUserId: null }).where(eq(reports.createdByUserId, userId));
      await tx.update(tags).set({ createdByUserId: null }).where(eq(tags.createdByUserId, userId));
      await tx.update(notificationProviders).set({ createdByUserId: null }).where(eq(notificationProviders.createdByUserId, userId));
      await tx.update(statusPages).set({ createdByUserId: null }).where(eq(statusPages.createdByUserId, userId));
      await tx.update(incidents).set({ createdByUserId: null }).where(eq(incidents.createdByUserId, userId));
      await tx.update(incidentUpdates).set({ createdByUserId: null }).where(eq(incidentUpdates.createdByUserId, userId));
      await tx.update(incidentTemplates).set({ createdByUserId: null }).where(eq(incidentTemplates.createdByUserId, userId));
      await tx.update(postmortems).set({ createdByUserId: null }).where(eq(postmortems.createdByUserId, userId));
      await tx.update(projectVariables).set({ createdByUserId: null }).where(eq(projectVariables.createdByUserId, userId));

      // 3. Preserve audit history while removing its user foreign key
      await tx.delete(notifications).where(eq(notifications.userId, userId));
      await tx.update(auditLogs).set({
        userId: null,
        details: sql`coalesce(${auditLogs.details}, '{}'::jsonb) || jsonb_build_object('deletedUserId', ${userId}::text)`,
      }).where(eq(auditLogs.userId, userId));

      // 3b. Verification rows hold the user id as text (trusted devices, 2FA challenges), so no cascade reaches them.
      await tx.delete(verification).where(eq(verification.value, userId));

      // 4. Delete user — CASCADE handles: session, account, member,
      //    project_members, invitation.inviterId
      await leaveSchedules(tx, userId);
      await tx.delete(user).where(eq(user.id, userId));

      // 5. Sessions in which this user impersonates somebody: impersonatedBy is a text column (non-FK), so no cascade reaches
      // them. After the user is gone, as the start of an impersonation holds the admin's row: one still under way is found here.
      await tx.delete(session).where(eq(session.impersonatedBy, userId));

      await input.audit(tx);
    });
  } catch (error) {
    if (error instanceof OrganizationCancelledDuringUserDeletionError) return { ok: false, reason: "organization_cancelled", message: error.message };
    if (error instanceof LeftAloneDuringUserDeletionError) return { ok: false, reason: "confirm_organizations", organizations: await soleMemberOrganizations(userId) };
    if (error instanceof SoleOwnerDuringUserDeletionError) return { ok: false, reason: "sole_owner", organization: error.organization };
    throw error;
  }

  // After commit: the stored photos belong to an account that no longer exists.
  await pruneAvatars(userId, null, 0);
  return { ok: true };
}
