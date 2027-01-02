import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/utils/db';
import { member, user as userTable, projectMembers, projects } from '@/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { getUserOrgRole } from '@/lib/rbac/middleware';
import { requireUserAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { Role } from '@/lib/rbac/permissions';
import { logAuditEvent } from '@/lib/audit-logger';
import { revokeMemberKeys } from '@/lib/security/disable-trigger-keys';
import { cancelPendingInvitesByInviter } from '@/lib/security/cancel-pending-invites';
import { updateMemberSchema } from '@/lib/validations/member';
import { watchAccess } from '@/lib/on-call/off-call';
import { unassignableProjectIds, unassignRevokedUser } from '@/lib/sre/incident-lifecycle';

import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

/** The caller's own role was read before the lock: hold it now, so an admin who was just demoted, removed or suspended changes nobody. */
async function stillHasRole(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string, organizationId: string, role: Role | null): Promise<boolean> {
  const [actor] = await tx.select({ role: member.role }).from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId))).for("share");
  const [person] = await tx.select({ banned: userTable.banned, banExpires: userTable.banExpires }).from(userTable).where(eq(userTable.id, userId)).for("share");
  return actor?.role === role && isCredentialOwnerActive(person);
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ memberId: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }
    
    if (!organizationId) {
      return NextResponse.json(
        { error: 'No active organization found' },
        { status: 400 }
      );
    }

    // Check if user is org admin
    const orgRole = await getUserOrgRole(userId, organizationId);
    const isOrgAdmin = orgRole === Role.ORG_ADMIN || orgRole === Role.ORG_OWNER;
    
    if (!isOrgAdmin) {
      return await permissionDeniedResponse(organizationId, 'Insufficient permissions to update member roles');
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON in request body' }, { status: 400 });
    }

    // `selectedProjects` is the invite endpoint's name for the same list; accept it as an alias.
    const projectAssignments = body.projectAssignments ?? body.selectedProjects;
    if (projectAssignments !== undefined && !Array.isArray(projectAssignments)) {
      return NextResponse.json(
        { error: 'Invalid project assignments' },
        { status: 400 }
      );
    }

    const rawProjectAssignments: unknown[] = Array.isArray(projectAssignments)
      ? projectAssignments
      : [];

    const extractedProjectIds = rawProjectAssignments.map((assignment) => {
      if (typeof assignment === 'string') {
        return assignment;
      }
      if (assignment && typeof assignment === 'object' && 'projectId' in assignment) {
        return (assignment as { projectId?: unknown }).projectId;
      }
      return undefined;
    });

    const hasInvalidProjectAssignments = extractedProjectIds.some(
      (projectId) => typeof projectId !== 'string' || projectId.trim().length === 0
    );

    if (hasInvalidProjectAssignments) {
      return NextResponse.json(
        { error: 'Invalid project assignments' },
        { status: 400 }
      );
    }

    const normalizedSelectedProjects = Array.from(
      new Set(extractedProjectIds.map((projectId) => (projectId as string).trim().toLowerCase()))
    );

    // Validate request body using Zod schema
    const parseResult = updateMemberSchema.safeParse({
      role: body.role,
      selectedProjects: normalizedSelectedProjects,
    });

    if (!parseResult.success) {
      const firstError = parseResult.error.issues[0];
      return NextResponse.json(
        { error: firstError?.message || 'Invalid request data' },
        { status: 400 }
      );
    }

    const { role, selectedProjects: selectedProjectIds } = parseResult.data;
    const requiresProjectAssignments =
      role === 'project_editor' || role === 'project_admin';

    // Prevent changing owner role
    if (!isUuid((await params).memberId)) return NextResponse.json({ error: "Member not found" }, { status: 404 });
    const existingMember = await db
      .select({
        id: member.userId,
        role: member.role,
        userName: userTable.name,
        userEmail: userTable.email
      })
      .from(member)
      .innerJoin(userTable, eq(member.userId, userTable.id))
      .where(and(
        eq(member.userId, resolvedParams.memberId),
        eq(member.organizationId, organizationId)
      ))
      .limit(1);

    if (existingMember.length === 0) {
      return NextResponse.json(
        { error: 'Member not found' },
        { status: 404 }
      );
    }

    if (existingMember[0].role === 'org_owner') {
      return NextResponse.json(
        { error: 'Cannot change owner role' },
        { status: 403 }
      );
    }

    // Prevent users from changing their own role
    if (resolvedParams.memberId === userId) {
      return NextResponse.json(
        { error: 'Cannot change your own role' },
        { status: 403 }
      );
    }

    // Prevent org_admin from assigning org_admin role (only org_owner can promote to org_admin)
    if (role === 'org_admin' && orgRole !== Role.ORG_OWNER) {
      return NextResponse.json(
        { error: 'Only organization owners can assign the org_admin role' },
        { status: 403 }
      );
    }

    // Prevent org_admin from modifying another org_admin (only org_owner can)
    if (existingMember[0].role === 'org_admin' && orgRole !== Role.ORG_OWNER) {
      return NextResponse.json(
        { error: 'Only organization owners can modify org admin members' },
        { status: 403 }
      );
    }

    const oldRole = existingMember[0].role;

    // No role conversion needed - store new RBAC roles directly

    // Get current project assignments BEFORE the transaction for audit logging
    const currentProjectAssignments = await db
      .select({
        projectId: projectMembers.projectId,
        projectName: projects.name
      })
      .from(projectMembers)
      .innerJoin(projects, eq(projectMembers.projectId, projects.id))
      .where(
        and(
          eq(projectMembers.userId, resolvedParams.memberId),
          eq(projects.organizationId, organizationId)
        )
      );

    const oldProjectIds = currentProjectAssignments.map(p => p.projectId);

    // SECURITY: Wrap all role update operations in a transaction
    // to prevent partial state (e.g., role updated but project assignments not changed)
    const offCall = await db.transaction(async (tx) => {
      const tellOnCall = await watchAccess(tx, { organizationId, userId: resolvedParams.memberId }, userId);
      // Serialize membership changes with leave so a departed user cannot regain assignments.
      const [lockedMember] = await tx.select({ role: member.role }).from(member)
        .where(and(eq(member.userId, resolvedParams.memberId), eq(member.organizationId, organizationId)))
        .for("update");
      if (!lockedMember) throw new Error('MEMBER_NOT_FOUND');
      if (lockedMember.role === 'org_owner') throw new Error('MEMBER_OWNER_PROTECTED');
      if (lockedMember.role === 'org_admin' && orgRole !== Role.ORG_OWNER) {
        throw new Error('MEMBER_ADMIN_PROTECTED');
      }
      if (!(await stillHasRole(tx, userId, organizationId, orgRole))) throw new Error('ACTOR_ROLE_CHANGED');
      // Update member role only after locking and revalidating its current role.
      const updatedMembers = await tx
        .update(member)
        .set({ 
          role: role
        })
        .where(and(
          eq(member.userId, resolvedParams.memberId),
          eq(member.organizationId, organizationId)
        )).returning({ id: member.id });
      if (!updatedMembers.length) throw new Error('MEMBER_NOT_FOUND');
      // Only org admins can invite, so a demoted admin's pending invitations must not stay usable.
      if (role !== 'org_admin') await cancelPendingInvitesByInviter(tx, resolvedParams.memberId, organizationId);

      const organizationProjects = await tx
        .select({ id: projects.id, status: projects.status })
        .from(projects)
        .where(eq(projects.organizationId, organizationId));

      // Assignments to the selected projects, and to deleted ones (they can be restored but not selected here), are kept
      // and follow the new role, unless it was set lower for that project. An organization admin's assignments never
      // counted, so those to the selected projects all follow. Every other assignment is removed. Other roles reach every project without assignments.
      const keptProjectIds = requiresProjectAssignments
        ? organizationProjects.filter((project) => project.status === 'deleted' || selectedProjectIds.includes(project.id)).map((project) => project.id)
        : [];
      const resetProjectIds = organizationProjects.map((project) => project.id).filter((id) => !keptProjectIds.includes(id));

      if (resetProjectIds.length > 0) {
        await tx
          .delete(projectMembers)
          .where(
            and(
              eq(projectMembers.userId, resolvedParams.memberId),
              inArray(projectMembers.projectId, resetProjectIds)
            )
          );
      }
      if (keptProjectIds.length > 0) {
        await tx
          .update(projectMembers)
          .set({ role })
          .where(
            and(
              eq(projectMembers.userId, resolvedParams.memberId),
              inArray(projectMembers.projectId, keptProjectIds),
              lockedMember.role === 'org_admin' ? inArray(projectMembers.projectId, selectedProjectIds) : eq(projectMembers.role, lockedMember.role)
            )
          );
      }

      // For project-scoped roles, validate exact project ownership/status and add the missing assignments.
      if (requiresProjectAssignments) {
        const validSelectedProjects = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.organizationId, organizationId),
              eq(projects.status, 'active'),
              inArray(projects.id, selectedProjectIds)
            )
          );

        if (validSelectedProjects.length !== selectedProjectIds.length) {
          throw new Error('MEMBER_PROJECT_SCOPE_MISMATCH');
        }

        if (validSelectedProjects.length > 0) {
          await tx.insert(projectMembers).values(
            validSelectedProjects.map((project) => ({
              userId: resolvedParams.memberId,
              projectId: project.id,
              role,
            }))
          // A kept assignment already has its role.
          ).onConflictDoNothing({ target: [projectMembers.userId, projectMembers.projectId] });
        }
      }

      // A downgrade can end the right to act on incidents: clear them once assignments are final (membership is locked above, the order assignIncident uses).
      if (role !== 'org_admin' && organizationProjects.length > 0) {
        const revokedProjectIds = await unassignableProjectIds(organizationId, organizationProjects.map(({ id }) => id), resolvedParams.memberId, tx);
        if (revokedProjectIds.length) await unassignRevokedUser(tx, { organizationId, projectIds: revokedProjectIds, userId: resolvedParams.memberId });
      }
      return tellOnCall();
    });

    // Get new project assignments after update for audit logging
    const newProjectAssignments = role !== 'project_viewer' ? await db
      .select({
        projectId: projectMembers.projectId,
        projectName: projects.name
      })
      .from(projectMembers)
      .innerJoin(projects, eq(projectMembers.projectId, projects.id))
      .where(
        and(
          eq(projectMembers.userId, resolvedParams.memberId),
          eq(projects.organizationId, organizationId)
        )
      ) : [];

    // Role update completed successfully

    // Calculate project assignment changes
    const addedProjects = newProjectAssignments.filter(np => 
      !oldProjectIds.includes(np.projectId)
    );
    const removedProjects = currentProjectAssignments.filter(cp => 
      !newProjectAssignments.some(np => np.projectId === cp.projectId)
    );

    // Determine if this is a role change, project change, or both
    const roleChanged = oldRole !== role;
    const projectsChanged = addedProjects.length > 0 || removedProjects.length > 0;
    
    let action = 'member_updated';
    let actionDescription = 'Member updated';
    
    if (roleChanged && projectsChanged) {
      action = 'member_role_and_projects_updated';
      actionDescription = 'Member role and project assignments updated';
    } else if (roleChanged) {
      action = 'member_role_updated';
      actionDescription = 'Member role updated';
    } else if (projectsChanged) {
      action = 'member_projects_updated';
      actionDescription = 'Member project assignments updated';
    }

    // Log the audit event with detailed project information
    await logAuditEvent({
      userId,
      organizationId,
      action,
      resource: 'member',
      resourceId: resolvedParams.memberId,
      metadata: {
        targetUserName: existingMember[0].userName,
        targetUserEmail: existingMember[0].userEmail,
        oldRole,
        newRole: role,
        roleChanged,
        projectsChanged,
        projectChanges: {
          added: addedProjects.map(p => ({ id: p.projectId, name: p.projectName })),
          removed: removedProjects.map(p => ({ id: p.projectId, name: p.projectName })),
          currentProjects: newProjectAssignments.map(p => ({ id: p.projectId, name: p.projectName })),
          previousProjects: currentProjectAssignments.map(p => ({ id: p.projectId, name: p.projectName }))
        },
        actionDescription
      },
      success: true
    });

    return NextResponse.json({
      success: true,
      message: actionDescription,
      data: {
        memberId: resolvedParams.memberId,
        newRole: role,
        oldRole,
        offCall
      }
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'MEMBER_NOT_FOUND') return NextResponse.json({ error: 'Member not found' }, { status: 404 });
      if (error.message === 'MEMBER_OWNER_PROTECTED') return NextResponse.json({ error: 'Cannot change owner role' }, { status: 403 });
      if (error.message === 'ACTOR_ROLE_CHANGED') return NextResponse.json({ error: 'Insufficient permissions to update member roles' }, { status: 403 });
      if (error.message === 'MEMBER_ADMIN_PROTECTED') return NextResponse.json({ error: 'Only organization owners can modify org admin members' }, { status: 403 });
    }
    if (error instanceof Error && error.message === 'MEMBER_PROJECT_SCOPE_MISMATCH') {
      return NextResponse.json(
        { error: 'One or more selected projects are invalid for this organization' },
        { status: 400 }
      );
    }

    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Error updating member role:', error);
    return NextResponse.json(
      { error: 'Failed to update member role' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ memberId: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId: currentUserId, organizationId: delOrgId, isCliAuth } = await requireUserAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (await isOrgPendingDeletion(delOrgId, { fresh: true })) return pendingDeletionResponse();
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }
    
    if (!delOrgId) {
      return NextResponse.json(
        { error: 'No active organization found' },
        { status: 400 }
      );
    }

    // Check if user is org admin
    const delOrgRole = await getUserOrgRole(currentUserId, delOrgId);
    const isOrgAdmin = delOrgRole === Role.ORG_ADMIN || delOrgRole === Role.ORG_OWNER;
    
    if (!isOrgAdmin) {
      return await permissionDeniedResponse(delOrgId, 'Insufficient permissions to remove members');
    }

    // Get member details for audit
    if (!isUuid((await params).memberId)) return NextResponse.json({ error: "Member not found" }, { status: 404 });
    const existingMember = await db
      .select({
        id: member.userId,
        role: member.role,
        userName: userTable.name,
        userEmail: userTable.email
      })
      .from(member)
      .innerJoin(userTable, eq(member.userId, userTable.id))
      .where(and(
        eq(member.userId, resolvedParams.memberId),
        eq(member.organizationId, delOrgId)
      ))
      .limit(1);

    if (existingMember.length === 0) {
      return NextResponse.json(
        { error: 'Member not found' },
        { status: 404 }
      );
    }

    if (existingMember[0].role === 'org_owner') {
      return NextResponse.json(
        { error: 'Cannot remove organization owner' },
        { status: 403 }
      );
    }

    // Prevent users from removing themselves
    if (resolvedParams.memberId === currentUserId) {
      return NextResponse.json(
        { error: 'Cannot remove yourself from the organization' },
        { status: 403 }
      );
    }

    // Prevent org_admin from removing another org_admin (only org_owner can)
    if (existingMember[0].role === 'org_admin' && delOrgRole !== Role.ORG_OWNER) {
      return NextResponse.json(
        { error: 'Only organization owners can remove org admin members' },
        { status: 403 }
      );
    }

    // Remove member and their project assignments in a transaction
    const outcome = await db.transaction(async (tx) => {
      const tellOnCall = await watchAccess(tx, { organizationId: delOrgId, userId: resolvedParams.memberId }, currentUserId);
      // Lock the membership first so a concurrent role/assignment update cannot
      // re-insert project assignments after this delete (the PUT handler locks too).
      const [locked] = await tx
        .select({ id: member.id, role: member.role })
        .from(member)
        .where(and(
          eq(member.userId, resolvedParams.memberId),
          eq(member.organizationId, delOrgId)
        ))
        .for('update');
      if (!locked) return 'gone' as const;
      // Role may have changed while waiting for the lock; repeat the protections.
      if (locked.role === 'org_owner') return 'forbidden' as const;
      if (locked.role === 'org_admin' && delOrgRole !== Role.ORG_OWNER) return 'forbidden' as const;
      if (!(await stillHasRole(tx, currentUserId, delOrgId, delOrgRole))) return 'forbidden' as const;

      // Clean up project member assignments for this org's projects
      const orgProjectIds = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.organizationId, delOrgId));

      if (orgProjectIds.length > 0) {
        await unassignRevokedUser(tx, { organizationId: delOrgId, projectIds: orgProjectIds.map(p => p.id), userId: resolvedParams.memberId });
        await tx
          .delete(projectMembers)
          .where(
            and(
              eq(projectMembers.userId, resolvedParams.memberId),
              inArray(projectMembers.projectId, orgProjectIds.map(p => p.id))
            )
          );
      }

      // Then remove member from organization
      await tx
        .delete(member)
        .where(and(
          eq(member.userId, resolvedParams.memberId),
          eq(member.organizationId, delOrgId)
        ));

      // Their trigger keys and CLI tokens must not outlive the membership.
      await revokeMemberKeys(tx, resolvedParams.memberId, delOrgId);
      await cancelPendingInvitesByInviter(tx, resolvedParams.memberId, delOrgId);
      return { offCall: await tellOnCall() };
    });

    if (outcome === 'gone') {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    }
    if (outcome === 'forbidden') {
      return await permissionDeniedResponse(delOrgId, 'Insufficient permissions to remove this member');
    }

    // Log the audit event
    await logAuditEvent({
      userId: currentUserId,
      organizationId: delOrgId,
      action: 'member_removed',
      resource: 'member',
      resourceId: resolvedParams.memberId,
      metadata: {
        removedUserName: existingMember[0].userName,
        removedUserEmail: existingMember[0].userEmail,
        removedUserRole: existingMember[0].role,
      },
      success: true
    });

    return NextResponse.json({
      success: true,
      message: 'Member removed from organization',
      data: {
        memberId: resolvedParams.memberId,
        removedRole: existingMember[0].role,
        offCall: outcome.offCall
      }
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Error removing member:', error);
    return NextResponse.json(
      { error: 'Failed to remove member' },
      { status: 500 }
    );
  }
}
