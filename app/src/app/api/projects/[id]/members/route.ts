import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from 'next/server';
import { hasPermissionForUser, forbiddenOrNotFound } from '@/lib/rbac/middleware';
import { requireUserAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { db } from '@/utils/db';
import { member, projects, projectMembers, user } from '@/db/schema';
import { eq, and, ne } from 'drizzle-orm';
import { projectRoleExceedsOrgRole, resolveEffectiveProjectRole } from '@/lib/rbac/effective-project-role';
import { checkRolePermissions } from '@/lib/rbac/permissions';
import { hasSuperAdminPower } from '@/lib/rbac/super-admin-power';
import { isCredentialOwnerActive } from '@/lib/security/credential-owner';
import { logAuditEvent } from '@/lib/audit-logger';
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { watchAccess } from "@/lib/on-call/off-call";
import { isAssignableUser, unassignRevokedUser } from "@/lib/sre/incident-lifecycle";

const MAX_MEMBER_BODY_BYTES = 16 * 1024;

const ROLE_ABOVE_ORG_ROLE_MESSAGE = "This role is higher than the member's organization role. Change their organization role first.";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The caller's access was read before the locks: hold it now, so someone who was just demoted, removed or suspended changes nobody. */
async function stillManagesMembers(tx: Tx, userId: string, organizationId: string, projectId: string): Promise<boolean> {
  const [inOrganization] = await tx.select({ role: member.role }).from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId))).for("share");
  const [inProject] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.userId, userId), eq(projectMembers.projectId, projectId))).for("share");
  const [person] = await tx.select({ role: user.role, twoFactorEnabled: user.twoFactorEnabled, banned: user.banned, banExpires: user.banExpires })
    .from(user).where(eq(user.id, userId)).for("share");
  if (!isCredentialOwnerActive(person)) return false;
  const role = resolveEffectiveProjectRole(inOrganization?.role, inProject?.role);
  return Boolean(role && checkRolePermissions(role, { project: ["manage_members"] })) || hasSuperAdminPower(person.role, person.twoFactorEnabled);
}

/**
 * GET /api/projects/[id]/members
 * List all members of a project
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId } = await requireUserAuthContext((await params).id);
    const projectId = resolvedParams.id;
    
    // Get project to determine organization
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const projectData = await db
      .select({ organizationId: projects.organizationId })
      .from(projects)
      .where(and(eq(projects.id, projectId), ne(projects.status, 'deleted')))
      .limit(1);
    
    if (projectData.length === 0) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      );
    }
    
    const organizationId = projectData[0].organizationId;
    
    // Check permission
    const canView = await hasPermissionForUser(userId, 'project', 'view', { organizationId, projectId });
    if (!canView) {
      return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions', 'Project not found');
    }
    
    // Get project members with user details
    const members = await db
      .select({
        id: projectMembers.id,
        userId: projectMembers.userId,
        role: projectMembers.role,
        createdAt: projectMembers.createdAt,
        userName: user.name,
        userEmail: user.email,
        userImage: user.image
      })
      .from(projectMembers)
      .innerJoin(user, eq(user.id, projectMembers.userId))
      .where(eq(projectMembers.projectId, projectId));
    
    return NextResponse.json({
      success: true,
      members: members.map(member => ({
        id: member.id,
        userId: member.userId,
        role: member.role,
        createdAt: member.createdAt,
        user: {
          id: member.userId,
          name: member.userName,
          email: member.userEmail,
          image: member.userImage
        }
      }))
    });
    
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Failed to get project members:', error);
    return NextResponse.json(
      { error: 'Failed to fetch project members' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/projects/[id]/members
 * Add a new member to the project
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId, isCliAuth } = await requireUserAuthContext((await params).id);
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }
    const projectId = resolvedParams.id;
    
    // Get project to determine organization
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const projectData = await db
      .select({ organizationId: projects.organizationId })
      .from(projects)
      .where(and(eq(projects.id, projectId), ne(projects.status, 'deleted')))
      .limit(1);
    
    if (projectData.length === 0) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      );
    }
    
    const organizationId = projectData[0].organizationId;
    
    // Check permission
    const canInvite = await hasPermissionForUser(userId, 'project', 'manage_members', { organizationId, projectId });
    if (!canInvite) {
      return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions to add members', 'Project not found');
    }
    
    const read = await readJsonBody(request, MAX_MEMBER_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const { userId: targetUserId, role = 'project_viewer' } = body;
    
    if (typeof targetUserId !== 'string' || !isUuid(targetUserId)) {
      return NextResponse.json(
        { error: 'User ID is required' },
        { status: 400 }
      );
    }
    
    // Validate role
    const validRoles = ['project_admin', 'project_editor', 'project_viewer'];
    if (!validRoles.includes(role)) {
      return NextResponse.json(
        { error: 'Invalid role specified' },
        { status: 400 }
      );
    }
    
    // Check if user exists
    const targetUser = await db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(eq(user.id, targetUserId))
      .limit(1);
    
    if (targetUser.length === 0) {
      return NextResponse.json(
        { error: 'User is not a member of this organization' },
        { status: 400 }
      );
    }

    const newMember = await db.transaction(async (tx) => {
      const tellOnCall = await watchAccess(tx, { organizationId, userId: targetUserId }, userId);
      // Serialize assignments with leave; checking outside this transaction can resurrect stale access.
      const [targetOrganizationMember] = await tx.select({ id: member.id, role: member.role }).from(member)
        .where(and(eq(member.userId, targetUserId), eq(member.organizationId, organizationId)))
        .for("update");
      if (!targetOrganizationMember) throw new Error('PROJECT_ORGANIZATION_MEMBER_REQUIRED');
      if (projectRoleExceedsOrgRole(targetOrganizationMember.role, role)) throw new Error('PROJECT_ROLE_ABOVE_ORG_ROLE');
      if (!(await stillManagesMembers(tx, userId, organizationId, projectId))) return null;
      const existingMember = await tx.select({ id: projectMembers.id }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, targetUserId)))
        .limit(1);
      if (existingMember.length) throw new Error('PROJECT_MEMBER_ALREADY_EXISTS');
      const [created] = await tx.insert(projectMembers).values({
        projectId, userId: targetUserId, role, createdAt: new Date(),
      }).returning();
      await tellOnCall();
      return created;
    });
    if (!newMember) return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions to add members', 'Project not found');

    await logAuditEvent({
      userId, organizationId, action: 'project_member_added', resource: 'project', resourceId: projectId,
      metadata: { targetUserId, role }, success: true,
    });

    return NextResponse.json({
      success: true,
      member: {
        id: newMember.id,
        userId: newMember.userId,
        role: newMember.role,
        createdAt: newMember.createdAt,
        user: targetUser[0]
      }
    }, { status: 201 });
    
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    if (error instanceof Error && error.message === 'PROJECT_ORGANIZATION_MEMBER_REQUIRED') {
      return NextResponse.json({ error: 'User is not a member of this organization' }, { status: 400 });
    }
    if (error instanceof Error && error.message === 'PROJECT_ROLE_ABOVE_ORG_ROLE') {
      return NextResponse.json({ error: ROLE_ABOVE_ORG_ROLE_MESSAGE }, { status: 400 });
    }
    if (error instanceof Error && error.message === 'PROJECT_MEMBER_ALREADY_EXISTS') {
      return NextResponse.json({ error: 'User is already a member of this project' }, { status: 400 });
    }
    console.error('Failed to add project member:', error);
    return NextResponse.json(
      { error: 'Failed to add project member' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/projects/[id]/members
 * Update a project member's role
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId, isCliAuth } = await requireUserAuthContext((await params).id);
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }
    const projectId = resolvedParams.id;
    
    // Get project to determine organization
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const projectData = await db
      .select({ organizationId: projects.organizationId })
      .from(projects)
      .where(and(eq(projects.id, projectId), ne(projects.status, 'deleted')))
      .limit(1);
    
    if (projectData.length === 0) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      );
    }
    
    const organizationId = projectData[0].organizationId;
    
    // Check permission
    const canManage = await hasPermissionForUser(userId, 'project', 'manage_members', { organizationId, projectId });
    if (!canManage) {
      return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions to manage members', 'Project not found');
    }
    
    const read = await readJsonBody(request, MAX_MEMBER_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const { userId: targetUserId, role } = body;
    
    if (typeof targetUserId !== 'string' || !isUuid(targetUserId) || !role) {
      return NextResponse.json(
        { error: 'User ID and role are required' },
        { status: 400 }
      );
    }
    
    // Validate role
    const validRoles = ['project_admin', 'project_editor', 'project_viewer'];
    if (!validRoles.includes(role)) {
      return NextResponse.json(
        { error: 'Invalid role specified' },
        { status: 400 }
      );
    }
    
    // Lock the org membership like POST, so a concurrent org-role change cannot slip in between check and write.
    const outcome = await db.transaction(async (tx) => {
      const tellOnCall = await watchAccess(tx, { organizationId, userId: targetUserId }, userId);
      const [targetOrganizationMember] = await tx.select({ role: member.role }).from(member)
        .where(and(eq(member.userId, targetUserId), eq(member.organizationId, organizationId)))
        .for("update");
      if (!targetOrganizationMember) return { error: 'User is not a member of this organization' } as const;
      if (projectRoleExceedsOrgRole(targetOrganizationMember.role, role)) return { error: ROLE_ABOVE_ORG_ROLE_MESSAGE } as const;
      if (!(await stillManagesMembers(tx, userId, organizationId, projectId))) return null;
      const [updated] = await tx
        .update(projectMembers)
        .set({ role })
        .where(and(
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetUserId)
        ))
        .returning();
      // A downgrade (editor -> viewer) removes the right to act on incidents: clear them after the membership lock above, the order assignIncident uses.
      if (updated && !(await isAssignableUser(organizationId, projectId, targetUserId, tx))) await unassignRevokedUser(tx, { organizationId, projectIds: [projectId], userId: targetUserId });
      await tellOnCall();
      return { updated } as const;
    });
    if (!outcome) return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions to manage members', 'Project not found');
    if ("error" in outcome) {
      return NextResponse.json({ error: outcome.error }, { status: 400 });
    }
    const updatedMember = outcome.updated;

    if (!updatedMember) {
      return NextResponse.json(
        { error: 'Member not found in project' },
        { status: 404 }
      );
    }
    
    await logAuditEvent({
      userId, organizationId, action: 'project_member_role_updated', resource: 'project', resourceId: projectId,
      metadata: { targetUserId, role }, success: true,
    });

    return NextResponse.json({
      success: true,
      member: updatedMember
    });
    
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Failed to update project member:', error);
    return NextResponse.json(
      { error: 'Failed to update project member' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/projects/[id]/members
 * Remove a member from the project
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId, isCliAuth } = await requireUserAuthContext((await params).id);
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }
    const projectId = resolvedParams.id;
    
    // Get project to determine organization
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const projectData = await db
      .select({ organizationId: projects.organizationId })
      .from(projects)
      .where(and(eq(projects.id, projectId), ne(projects.status, 'deleted')))
      .limit(1);
    
    if (projectData.length === 0) {
      return NextResponse.json(
        { error: 'Project not found' },
        { status: 404 }
      );
    }
    
    const organizationId = projectData[0].organizationId;
    
    // Check permission
    const canManage = await hasPermissionForUser(userId, 'project', 'manage_members', { organizationId, projectId });
    if (!canManage) {
      return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions to remove members', 'Project not found');
    }
    
    const { searchParams } = new URL(request.url);
    const targetUserId = searchParams.get('userId');
    
    if (!targetUserId || !isUuid(targetUserId)) {
      return NextResponse.json(
        { error: 'User ID is required' },
        { status: 400 }
      );
    }
    
    // In new RBAC system, projects don't have individual owners
    // Organization owners manage all projects, so no last-owner check needed
    
    // Remove member
    const removed = await db.transaction(async (tx) => {
      const tellOnCall = await watchAccess(tx, { organizationId, userId: targetUserId }, userId);
      if (!(await stillManagesMembers(tx, userId, organizationId, projectId))) return null;
      const rows = await tx
        .delete(projectMembers)
        .where(and(
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetUserId)
        ))
        .returning({ id: projectMembers.id });
      // An incident must not stay assigned to someone who can no longer act on it; org owners and admins keep access through their role.
      if (rows.length && !(await isAssignableUser(organizationId, projectId, targetUserId, tx))) await unassignRevokedUser(tx, { organizationId, projectIds: [projectId], userId: targetUserId });
      await tellOnCall();
      return rows;
    });
    if (!removed) return await forbiddenOrNotFound(userId, organizationId, 'Insufficient permissions to remove members', 'Project not found');
    if (removed.length) {
      await logAuditEvent({
        userId, organizationId, action: 'project_member_removed', resource: 'project', resourceId: projectId,
        metadata: { targetUserId }, success: true,
      });
    }
    
    return NextResponse.json({
      success: true,
      message: 'Member removed from project successfully'
    });
    
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Failed to remove project member:', error);
    return NextResponse.json(
      { error: 'Failed to remove project member' },
      { status: 500 }
    );
  }
}
