import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { member, organization, projectMembers, projects, user } from "@/db/schema";
import { emailAppUrl } from "@/emails/base-layout";
import { getAuditActor } from "@/lib/audit-actor";
import { logAuditEvent } from "@/lib/audit-logger";
import { OrgPendingDeletionError, readOrgPendingOn } from "@/lib/deletion/org-state";
import { renderOwnershipTransferEmail } from "@/lib/email-renderer";
import { EmailService, isEmailConfigured } from "@/lib/email-service";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";

export class TransferOwnershipError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) {
    super(message);
  }
}

type Person = { name: string; email: string };
export type OwnershipTransfer = { organizationName: string; previousOwner: Person; newOwner: Person };

/**
 * Makes an existing member the owner and turns the current owner into an Org Admin, in one transaction, so the
 * organization always has an owner. Billing is untouched: it belongs to the organization, not to a person.
 */
export async function transferOwnership(input: {
  organizationId: string; actorUserId: string; newOwnerUserId: string;
}): Promise<OwnershipTransfer> {
  const { organizationId, actorUserId, newOwnerUserId } = input;
  if (newOwnerUserId === actorUserId) throw new TransferOwnershipError("You already own this organization", 400);
  // Looked up before any lock is taken: it can need its own pool connection.
  const actor = await getAuditActor(actorUserId);

  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
    // Serializes transfers with each other and with a deletion request. Weaker than FOR UPDATE on purpose: someone
    // leaving holds their member row and then writes an audit row that references the organization.
    const pending = await readOrgPendingOn(tx, organizationId, "no key update");
    if (pending) throw new OrgPendingDeletionError();
    const [org] = await tx.select({ name: organization.name }).from(organization).where(eq(organization.id, organizationId));
    if (!org) throw new TransferOwnershipError("Organization not found", 404);

    // Everything is checked again under the locks: roles can have changed since the request was authorized.
    const members = await tx.select({ id: member.id, userId: member.userId, role: member.role }).from(member)
      .where(and(eq(member.organizationId, organizationId), inArray(member.userId, [actorUserId, newOwnerUserId])))
      .orderBy(asc(member.id)).for("update");
    const current = members.find((row) => row.userId === actorUserId);
    const next = members.find((row) => row.userId === newOwnerUserId);
    if (current?.role !== "org_owner") throw new TransferOwnershipError("Only organization owners can transfer ownership", 403);
    if (!next) throw new TransferOwnershipError("Member not found", 404);
    if (next.role === "org_owner") throw new TransferOwnershipError("This member already owns the organization", 409);

    const people = await tx.select({ id: user.id, name: user.name, email: user.email, role: user.role, banned: user.banned, banExpires: user.banExpires })
      .from(user).where(inArray(user.id, [actorUserId, newOwnerUserId]));
    const previousOwner = people.find((row) => row.id === actorUserId)!;
    const newOwner = people.find((row) => row.id === newOwnerUserId)!;
    // One message for both: a suspended account could not act as owner, and platform administrators are never team members.
    if (!isCredentialOwnerActive(newOwner) || newOwner.role === "super_admin") {
      throw new TransferOwnershipError("This member can't become the owner. Choose someone else.", 409);
    }

    // An account can open only one organization it owns (see selectDefaultOrganization), so a second one would lock
    // everybody out of the other's billing and deletion. The lock makes two transfers to one person take turns.
    await tx.select({ id: user.id }).from(user).where(eq(user.id, newOwnerUserId)).for("no key update");
    const [owned] = await tx.select({ id: member.id }).from(member)
      .where(and(eq(member.userId, newOwnerUserId), eq(member.role, "org_owner"), ne(member.organizationId, organizationId))).limit(1);
    if (owned) {
      throw new TransferOwnershipError("This member already owns another organization, and an account can own only one. Choose someone else, or ask them to transfer or delete theirs first.", 409);
    }

    await tx.update(member).set({ role: "org_admin" }).where(eq(member.id, current.id));
    await tx.update(member).set({ role: "org_owner" }).where(eq(member.id, next.id));
    // An owner reaches every project through the organization role, so per-project assignments no longer apply.
    await tx.delete(projectMembers).where(and(
      eq(projectMembers.userId, newOwnerUserId),
      inArray(projectMembers.projectId, tx.select({ id: projects.id }).from(projects).where(eq(projects.organizationId, organizationId))),
    ));
    await logAuditEvent({
      userId: actorUserId, organizationId, action: "organization_ownership_transferred", resource: "organization", resourceId: organizationId, success: true,
      metadata: {
        organizationName: org.name,
        previousOwnerUserId: actorUserId, previousOwnerEmail: previousOwner.email,
        newOwnerUserId, newOwnerEmail: newOwner.email, newOwnerPreviousRole: next.role,
      },
    }, tx, { strict: true, actor });

    return {
      organizationName: org.name,
      previousOwner: { name: previousOwner.name, email: previousOwner.email },
      newOwner: { name: newOwner.name, email: newOwner.email },
    };
  });
}

/** Best effort: the transfer is already committed, so a mail problem is logged and never reported as a failed transfer. */
export async function sendOwnershipTransferEmails(transfer: OwnershipTransfer): Promise<void> {
  if (!isEmailConfigured()) return;
  const organizationUrl = `${emailAppUrl()}/org-admin`;
  for (const recipient of ["new_owner", "previous_owner"] as const) {
    try {
      const other = recipient === "new_owner" ? transfer.previousOwner : transfer.newOwner;
      const content = await renderOwnershipTransferEmail({
        recipient, organizationName: transfer.organizationName, otherPersonName: other.name || other.email, organizationUrl,
      });
      const to = recipient === "new_owner" ? transfer.newOwner.email : transfer.previousOwner.email;
      const result = await EmailService.getInstance().sendEmail({ to, subject: content.subject, text: content.text, html: content.html });
      if (!result.success) console.error(`Failed to send the ownership transfer email (${recipient})`);
    } catch (error) {
      console.error(`Failed to send the ownership transfer email (${recipient}):`, error);
    }
  }
}
