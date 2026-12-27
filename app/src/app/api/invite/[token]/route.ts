import { NextRequest, NextResponse } from 'next/server';
import { safeErrorFields } from "@/lib/log-safe-error";
import { getCachedAuthSession } from "@/lib/session-cache";
import { getActiveTrial, hasPaidAccess } from "@/lib/execution/trial-limits";
import { db } from '@/utils/db';
import { invitation, member, organization, planLimits, projects, projectMembers, session, user as userTable } from '@/db/schema';
import { eq, ne, and, inArray, desc, asc, gt, sql } from 'drizzle-orm';
import { requireUserAuthContext, isAuthError, authErrorStatus, authErrorResponse } from '@/lib/auth-context';
import { getCurrentUser } from '@/lib/session';
import { withPlanLimitLock } from "@/lib/middleware/plan-limit-lock";
import { effectiveMemberLimit } from "@/lib/billing/member-seats";
import { isCloudHosted, isPolarEnabled } from '@/lib/feature-flags';
import { isEmailConfigured } from "@/lib/email-service";
import { isUndeliverableRecipient } from "@/lib/email-recipient-policy";
import { isOrgPendingDeletion, pendingDeletionResponse, readOrgPendingOn } from "@/lib/deletion/org-state";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { invitedProjectIds } from "@/lib/invitation-project-info";
import { isUuid } from "@/lib/uuid";
import { isSreEnabled } from "@/sre/lib/feature-gates";

/**
 * Mailbox proof wherever a verification email can reach this address; on a self-hosted server
 * without SMTP, or for a domain the mailer never sends to, the invite link the admin shared is the proof.
 */
const needsMailboxProof = (email: string) => isCloudHosted() || (isEmailConfigured() && !isUndeliverableRecipient(email));

const DECLINED = "This invitation was declined. An organization admin can send you a new one.";
const endedMessage = (status: string) => status === "rejected" ? DECLINED : "Invitation has already been used or cancelled";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  const params = await context.params;
  const { token } = params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
    return NextResponse.json({ error: "Invalid invitation token" }, { status: 400 });
  }

  try {
    // Get invitation details with inviter info
    const inviteDetails = await db
      .select({
        id: invitation.id,
        organizationId: invitation.organizationId,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        selectedProjects: invitation.selectedProjects,
        orgName: organization.name,
        inviterName: userTable.name,
        inviterEmail: userTable.email,
      })
      .from(invitation)
      .innerJoin(organization, eq(invitation.organizationId, organization.id))
      .innerJoin(userTable, eq(invitation.inviterId, userTable.id))
      .where(eq(invitation.id, token))
      .limit(1);

    if (inviteDetails.length === 0) {
      return NextResponse.json(
        { error: 'Invitation not found', code: 'INVITE_UNAVAILABLE' },
        { status: 404 }
      );
    }

    const invite = inviteDetails[0];

    // Check if invitation is expired
    if (new Date() > invite.expiresAt) {
      return NextResponse.json(
        { error: 'Invitation has expired', code: 'INVITE_UNAVAILABLE' },
        { status: 400 }
      );
    }

    // Check if invitation is already used
    if (invite.status !== 'pending') {
      return NextResponse.json(
        { error: endedMessage(invite.status), code: 'INVITE_UNAVAILABLE' },
        { status: 400 }
      );
    }

    const viewer = await getCachedAuthSession();
    const isMatchingUser = Boolean(viewer?.user?.email &&
      viewer.user.email.toLowerCase().trim() === invite.email.toLowerCase().trim());
    const canViewEmail = isMatchingUser;
    const canViewPersonalDetails = isMatchingUser && (viewer?.user?.emailVerified === true || !needsMailboxProof(invite.email));

    const invitedIds = invitedProjectIds(invite.selectedProjects).filter(isUuid);
    const namesProjects = canViewPersonalDetails && invitedIds.length > 0 && ['project_admin', 'project_editor'].includes(invite.role?.toLowerCase() ?? '');
    const invitedProjects = namesProjects
      ? await db.select({ name: projects.name }).from(projects)
          .where(and(inArray(projects.id, invitedIds), eq(projects.organizationId, invite.organizationId), eq(projects.status, 'active')))
          .orderBy(desc(projects.isDefault), asc(projects.createdAt), asc(projects.id))
      : [];

    return NextResponse.json({
      success: true,
      data: {
        // Public invite pages need only the organization, role and expiry.
        // Personal details are returned only to the matching account.
        organizationName: invite.orgName,
        ...(canViewEmail ? { email: invite.email } : {}),
        role: invite.role,
        expiresAt: invite.expiresAt.toISOString(),
        onCall: isSreEnabled(),
        ...(canViewPersonalDetails ? {
          inviterName: invite.inviterName,
          inviterEmail: invite.inviterEmail,
          projectNames: invitedProjects.map((project) => project.name),
        } : {}),
      }
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('Error fetching invitation:', safeErrorFields(error));
    return NextResponse.json(
      { error: 'Failed to fetch invitation details' },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  const params = await context.params;
  const { token } = params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
    return NextResponse.json({ error: "Invalid invitation token" }, { status: 400 });
  }

  try {
    // Try to get current user, but don't require authentication
    let currentUser;
    try {
      await requireUserAuthContext();
      // Acceptance acts on the cookie user, so no CLI exemption: a bearer header must not skip this check.
      const originError = requireSessionSameOrigin(request);
      if (originError) return originError;
      currentUser = await getCurrentUser();
    } catch (authError) {
      // Authenticated but not permitted (403) must not look like "sign in first"
      if (authErrorStatus(authError) === 403) return authErrorResponse(authError);
      // User is not authenticated, that's ok for invitation acceptance
      return NextResponse.json(
        { error: 'Please sign in first to accept the invitation' },
        { status: 401 }
      );
    }

    if (!currentUser) {
      return NextResponse.json(
        { error: 'Please sign in first to accept the invitation' },
        { status: 401 }
      );
    }

    // Get invitation details
    const inviteDetails = await db
      .select({
        id: invitation.id,
        organizationId: invitation.organizationId,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        selectedProjects: invitation.selectedProjects,
        inviterId: invitation.inviterId,
        orgName: organization.name
      })
      .from(invitation)
      .innerJoin(organization, eq(invitation.organizationId, organization.id))
      .where(eq(invitation.id, token))
      .limit(1);

    if (inviteDetails.length === 0) {
      return NextResponse.json(
        { error: 'Invitation not found', code: 'INVITE_UNAVAILABLE' },
        { status: 404 }
      );
    }

    const invite = inviteDetails[0];

    // Check if invitation is expired
    if (new Date() > invite.expiresAt) {
      return NextResponse.json(
        { error: 'Invitation has expired', code: 'INVITE_UNAVAILABLE' },
        { status: 400 }
      );
    }

    // Check if invitation is already used
    if (invite.status !== 'pending') {
      return NextResponse.json(
        { error: endedMessage(invite.status), code: 'INVITE_UNAVAILABLE' },
        { status: 400 }
      );
    }

    // Check if the current user's email matches the invitation
    if (currentUser.email.toLowerCase().trim() !== invite.email.toLowerCase().trim()) {
      return NextResponse.json(
        { error: 'This invitation is for a different email address', code: 'EMAIL_MISMATCH' },
        { status: 400 }
      );
    }
    // Only a pending invitation addressed to this user learns the organization's deletion state.
    if (await isOrgPendingDeletion(invite.organizationId, { fresh: true })) return pendingDeletionResponse();
    if (needsMailboxProof(currentUser.email)) {
      const [acceptingUser] = await db
        .select({ emailVerified: userTable.emailVerified })
        .from(userTable)
        .where(eq(userTable.id, currentUser.id))
        .limit(1);
      if (!acceptingUser?.emailVerified) {
        return NextResponse.json(
          { error: 'Verify your email address before accepting this invitation', code: 'EMAIL_NOT_VERIFIED' },
          { status: 403 }
        );
      }
    }

    // Check if user is already a member
    const existingMember = await db
      .select({ id: member.userId })
      .from(member)
      .where(and(
        eq(member.userId, currentUser.id),
        eq(member.organizationId, invite.organizationId)
      ))
      .limit(1);

    if (existingMember.length > 0) {
      return NextResponse.json(
        { error: 'You are already a member of this organization' },
        { status: 400 }
      );
    }

    // SECURITY: Wrap all invitation acceptance operations in a transaction
    // to prevent partial state (e.g., member added but projects not assigned,
    // or operations succeed but invitation not marked as accepted).
    // SECURITY: Runtime role validation to prevent privilege escalation.
    // The TypeScript `as` cast on invite.role provides no runtime safety.
    const VALID_INVITE_ROLES = ['org_admin', 'project_admin', 'project_editor', 'project_viewer'];
    if (!invite.role || !VALID_INVITE_ROLES.includes(invite.role.toLowerCase())) {
      return NextResponse.json(
        { error: 'Invalid invitation role' },
        { status: 400 }
      );
    }

    const sessionData = await getCachedAuthSession();
    if (!sessionData?.session?.token) {
      return NextResponse.json({ error: 'Please sign in again to accept the invitation' }, { status: 401 });
    }

    await withPlanLimitLock(invite.organizationId, "members", async (tx) => {
      // Serialize acceptance with signup and other invitations for this user.
      // The user lock makes the membership check authoritative across requests.
      const [acceptingUser] = await tx.select({ id: userTable.id, role: userTable.role }).from(userTable)
        .where(eq(userTable.id, currentUser.id)).limit(1).for("update");
      if (!acceptingUser) throw new Error('INVITE_SESSION_CHANGED');
      // A deletion request takes this row FOR UPDATE: either it commits first and this refuses, or this commits first and the request sees the member.
      if (await readOrgPendingOn(tx, invite.organizationId, 'share')) throw new Error('INVITE_ORG_PENDING');
      // Platform administrators are never team members; the invite flow cannot reveal them, so refuse here with the generic error.
      if (acceptingUser.role === 'super_admin') throw new Error('INVITE_ALREADY_USED');
      // Plan limits only exist when Polar billing is active; cloud mode without
      // Polar (dev, staging, e2e) has no plans to enforce.
      if (isPolarEnabled()) {
        const [org] = await tx.select({
          subscriptionPlan: organization.subscriptionPlan, polarCustomerId: organization.polarCustomerId,
          subscriptionStatus: organization.subscriptionStatus, subscriptionEndsAt: organization.subscriptionEndsAt,
          memberUnits: organization.memberUnits,
        }).from(organization)
          .where(eq(organization.id, invite.organizationId)).limit(1).for("update");
        const [existingMember] = await tx.select({ id: member.id }).from(member)
          .where(and(eq(member.organizationId, invite.organizationId), eq(member.userId, currentUser.id))).limit(1);
        if (!existingMember) {
          if (!org) throw new Error("INVITE_MEMBER_LIMIT");
          // A paid plan sets the cap; an organization on a free trial has no plan and uses its trial's cap.
          let maxMembers: number | undefined;
          if (hasPaidAccess(org, new Date())) {
            const [limits] = await tx.select({ max: planLimits.maxTeamMembers }).from(planLimits)
              .where(eq(planLimits.plan, org.subscriptionPlan as "plus" | "pro")).limit(1);
            maxMembers = limits
              ? effectiveMemberLimit({ plan: org.subscriptionPlan ?? "", maxTeamMembers: limits.max }, org.memberUnits)
              : undefined;
          } else {
            maxMembers = (await getActiveTrial(invite.organizationId, tx))?.maxTeamMembers;
          }
          if (maxMembers === undefined) throw new Error("INVITE_MEMBER_LIMIT");
          const [members] = await tx.select({ count: sql<number>`count(*)::int` }).from(member)
            .where(eq(member.organizationId, invite.organizationId));
          if (Number(members?.count ?? 0) >= maxMembers) throw new Error("INVITE_MEMBER_LIMIT");
        }
      }
      // The inviter must still be allowed to invite; removal/demotion also cancels their invitations,
      // this covers one created before that. Locked so a concurrent demotion cannot slip past.
      const [inviter] = await tx.select({ role: member.role }).from(member)
        .where(and(eq(member.organizationId, invite.organizationId), eq(member.userId, invite.inviterId)))
        .for("share");
      if (inviter?.role !== 'org_owner' && inviter?.role !== 'org_admin') throw new Error('INVITE_ALREADY_USED');
      // Claim the pending invitation before any membership/session changes.
      // A concurrent acceptance/cancellation must not succeed twice.
      const [claimed] = await tx.update(invitation).set({ status: 'accepted' })
        .where(and(eq(invitation.id, token), eq(invitation.status, 'pending'), gt(invitation.expiresAt, new Date())))
        .returning({ id: invitation.id });
      if (!claimed) throw new Error('INVITE_ALREADY_USED');
      const role = invite.role!.toLowerCase();
      const requiresProjectAssignments = role === 'project_admin' || role === 'project_editor';

      // Do not catch unique violations inside PostgreSQL transactions: they
      // abort the transaction. A duplicate membership is safe to leave intact.
      await tx.insert(member).values({
        organizationId: invite.organizationId,
        userId: currentUser.id,
        role: role as 'org_admin' | 'project_admin' | 'project_editor' | 'project_viewer',
        createdAt: new Date(),
      }).onConflictDoNothing({ target: [member.userId, member.organizationId] });

      // 2. Assign user to selected projects
      const invitedIds = invitedProjectIds(invite.selectedProjects);
      if (!invitedIds.every(isUuid)) throw new Error("INVITE_PROJECT_SCOPE_MISMATCH");
      if (requiresProjectAssignments && invitedIds.length === 0) throw new Error("INVITE_PROJECT_SCOPE_MISMATCH");

      let assignedProjectIds: string[] = [];
      if (requiresProjectAssignments) {
        // SECURITY: a project of another organization makes the whole invitation invalid.
        const [foreign] = await tx.select({ id: projects.id }).from(projects)
          .where(and(inArray(projects.id, invitedIds), ne(projects.organizationId, invite.organizationId))).limit(1);
        if (foreign) throw new Error("INVITE_PROJECT_SCOPE_MISMATCH");

        // A project deleted since the invitation is left out. Locked, so a deletion in progress
        // either finishes first and is left out too, or starts after this member was added.
        const activeProjects = await tx.select({ id: projects.id }).from(projects)
          .where(and(
            inArray(projects.id, invitedIds),
            eq(projects.status, 'active'),
            eq(projects.organizationId, invite.organizationId)
          )).for("share");
        if (activeProjects.length === 0) throw new Error("INVITE_PROJECTS_DELETED");
        assignedProjectIds = activeProjects.map((project) => project.id);

        for (const projectId of assignedProjectIds) {
          await tx.insert(projectMembers).values({
            userId: currentUser.id,
            projectId,
            role: role as 'project_admin' | 'project_editor',
            createdAt: new Date(),
          }).onConflictDoNothing({ target: [projectMembers.userId, projectMembers.projectId] });
        }

        // Ids only: emails and organization names are personal data.
        console.log(`✅ Assigned user ${currentUser.id} to projects ${assignedProjectIds.join(', ')} in organization ${invite.organizationId}`);
      }

      // Select both tenant scopes in the same transaction as acceptance.
      const isProjectScopedRole = requiresProjectAssignments;
      const firstProject = isProjectScopedRole
        ? await tx
            .select({ id: projects.id })
            .from(projects)
            .innerJoin(projectMembers, and(
              eq(projectMembers.projectId, projects.id),
              eq(projectMembers.userId, currentUser.id)
            ))
            .where(and(
              eq(projects.organizationId, invite.organizationId),
              eq(projects.status, 'active')
            ))
            .orderBy(desc(projects.isDefault), asc(projects.createdAt), asc(projects.id))
            .limit(1)
        : await tx
            .select({ id: projects.id })
            .from(projects)
            .innerJoin(member, and(
              eq(member.organizationId, invite.organizationId),
              eq(member.userId, currentUser.id)
            ))
            .where(and(
              eq(projects.organizationId, invite.organizationId),
              eq(projects.status, 'active')
            ))
            .orderBy(desc(projects.isDefault), asc(projects.createdAt), asc(projects.id))
            .limit(1);

      const [selected] = await tx.update(session)
        .set({ activeOrganizationId: invite.organizationId, activeProjectId: firstProject[0]?.id ?? null })
        .where(and(eq(session.token, sessionData.session.token), eq(session.userId, currentUser.id)))
        .returning({ id: session.id });
      if (!selected) throw new Error('INVITE_SESSION_CHANGED');

      await logAuditEvent({
        userId: currentUser.id,
        organizationId: invite.organizationId,
        action: "member_joined",
        resource: "member",
        resourceId: currentUser.id,
        metadata: { role, invitationId: token, projectIds: assignedProjectIds },
        success: true,
      }, tx, { strict: true });
    });

    return NextResponse.json({
      success: true,
      data: {
        organizationName: invite.orgName,
        role: invite.role,
        message: `Successfully joined ${invite.orgName} as ${invite.role}`
      }
    });
  } catch (error) {
    if (error instanceof Error && error.message === "INVITE_MEMBER_LIMIT") {
      return NextResponse.json({ error: "The organization has reached its current plan's member limit. Ask an owner to upgrade or free a seat.", code: "INVITE_MEMBER_LIMIT" }, { status: 402 });
    }
    if (error instanceof Error && error.message === 'INVITE_ORG_PENDING') return pendingDeletionResponse();
    if (error instanceof Error && error.message === 'INVITE_SESSION_CHANGED') {
      return NextResponse.json({ error: 'Session changed. Please sign in again.' }, { status: 401 });
    }
    if (error instanceof Error && error.message === 'INVITE_ALREADY_USED') {
      return NextResponse.json({ error: 'Invitation has expired, been used or cancelled', code: 'INVITE_UNAVAILABLE' }, { status: 400 });
    }
    if (error instanceof Error && error.message === "INVITE_PROJECTS_DELETED") {
      return NextResponse.json(
        { error: 'The projects in this invitation were deleted. Ask your organization admin for a new invitation.' },
        { status: 400 }
      );
    }
    if (error instanceof Error && error.message === "INVITE_PROJECT_SCOPE_MISMATCH") {
      return NextResponse.json(
        { error: 'Invitation contains invalid project assignments. Please request a new invitation.' },
        { status: 400 }
      );
    }

    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }

    console.error('Error accepting invitation:', safeErrorFields(error));
    return NextResponse.json(
      { error: 'Failed to accept invitation' },
      { status: 500 }
    );
  }
}

/**
 * Declines a pending invitation. The emailed link is enough: nobody needs an account to say no.
 * Never reachable by opening the link (mail scanners do that), only by this method.
 */
export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  const { token } = await context.params;
  if (!isUuid(token)) return NextResponse.json({ error: "Invalid invitation token" }, { status: 400 });
  const originError = requireSessionSameOrigin(request);
  if (originError) return originError;

  try {
    const declined = await db.transaction(async (tx) => {
      // Same guard as accepting, so of an accept and a decline at the same time only one wins.
      const [invite] = await tx.update(invitation).set({ status: "rejected" })
        .where(and(eq(invitation.id, token), eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date())))
        .returning({ organizationId: invitation.organizationId, email: invitation.email, role: invitation.role });
      if (!invite) return false;
      // No user on the record: the link proves access to the mailbox, not who clicked.
      await logAuditEvent({
        organizationId: invite.organizationId,
        action: "invitation_declined",
        resource: "invitation",
        resourceId: token,
        metadata: { declinedEmail: invite.email, declinedRole: invite.role },
        success: true,
      }, tx, { strict: true });
      return true;
    });
    if (declined) return NextResponse.json({ success: true });

    const [invite] = await db.select({ status: invitation.status }).from(invitation).where(eq(invitation.id, token)).limit(1);
    if (!invite) return NextResponse.json({ error: "Invitation not found", code: "INVITE_UNAVAILABLE" }, { status: 404 });
    return NextResponse.json(
      { error: invite.status === "pending" ? "Invitation has expired" : endedMessage(invite.status), code: "INVITE_UNAVAILABLE" },
      { status: 400 }
    );
  } catch (error) {
    console.error("Error declining invitation:", safeErrorFields(error));
    return NextResponse.json({ error: "Failed to decline invitation" }, { status: 500 });
  }
}
