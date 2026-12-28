import { isUuid } from "@/lib/uuid";
import { safeErrorFields } from "@/lib/log-safe-error";
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/utils/db';
import { user, session } from '@/db/schema';
import { requireAdmin } from '@/lib/admin';
import { revokeUserApiCredentials } from '@/lib/security/password-reset-cleanup';
import { adminDeniedResponse } from '@/lib/admin-errors';
import { getCurrentUser } from '@/lib/session';
import { auth } from '@/utils/auth';
import { headers } from 'next/headers';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { logAdminEvent, logImpersonationEvent } from '@/lib/audit-logger';
import { checkAdminRateLimit } from '@/lib/session-security';
import { deleteUserAccount, soleOwnedOrganization } from '@/lib/deletion/user-account';
import { isImpersonatedSession } from '@/lib/rbac/middleware';
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  try {
    await requireAdmin();
    
    if (!isUuid((await params).id)) return NextResponse.json({ error: "User not found" }, { status: 404 });
    const [userData] = await db
      .select()
      .from(user)
      .where(eq(user.id, resolvedParams.id))
      .limit(1);
    
    if (!userData) {
      return NextResponse.json(
        { success: false, error: 'User not found' },
        { status: 404 }
      );
    }
    
    return NextResponse.json({
      success: true,
      data: userData
    });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error('Admin user GET error:', safeErrorFields(error));
    return NextResponse.json(
      { success: false, error: 'Failed to fetch user' },
      { status: error instanceof Error && error.message === 'Admin privileges required' ? 403 : 500 }
    );
  }
}

// Mirrors user_role_canonical_check: global roles are super_admin or project_viewer.
const updateUserSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    email: z.string().trim().toLowerCase().email().max(320).optional(),
    role: z.enum(['super_admin', 'project_viewer']).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'No fields to update');

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const currentAdmin = await getCurrentUser();
    if (!currentAdmin) throw new Error('Authentication required');

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const parsed = updateUserSchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid user update' },
        { status: 400 }
      );
    }
    const changes = parsed.data;

    if (
      resolvedParams.id === currentAdmin.id &&
      changes.role !== undefined &&
      changes.role !== 'super_admin'
    ) {
      return NextResponse.json(
        { success: false, error: 'Cannot remove your own super admin role' },
        { status: 400 }
      );
    }

    if (!isUuid((await params).id)) return NextResponse.json({ error: "User not found" }, { status: 404 });
    const [before] = await db
      .select({ name: user.name, email: user.email, role: user.role })
      .from(user)
      .where(eq(user.id, resolvedParams.id))
      .limit(1);

    const applyChanges = (executor: Pick<typeof db, 'update'>) =>
      executor
        .update(user)
        .set({ ...changes, updatedAt: new Date() })
        .where(eq(user.id, resolvedParams.id))
        .returning();

    let updatedUser: typeof user.$inferSelect | undefined;
    if (before?.role === 'super_admin' && changes.role !== undefined && changes.role !== 'super_admin') {
      // Lock every super admin row so two concurrent demotions cannot both pass the check.
      const outcome = await db.transaction(async (tx) => {
        const admins = await tx.select({ id: user.id }).from(user).where(eq(user.role, 'super_admin')).for('update');
        if (admins.length <= 1 && admins.some((a) => a.id === resolvedParams.id)) return 'last-admin' as const;
        return (await applyChanges(tx))[0];
      });
      if (outcome === 'last-admin') {
        return NextResponse.json(
          { success: false, error: 'Cannot demote the last super admin' },
          { status: 409 }
        );
      }
      updatedUser = outcome;
    } else if (before && before.role !== 'super_admin' && changes.role === 'super_admin') {
      // Promotion and sign-out commit together: a session someone else already holds must never gain admin
      // power, and the row lock orders this against a concurrent impersonation of the same user.
      updatedUser = await db.transaction(async (tx) => {
        const [promoted] = await applyChanges(tx);
        if (promoted) {
          await tx.delete(session).where(eq(session.userId, resolvedParams.id));
          // CLI tokens, MCP connections and pending device logins resolve their owner's super-admin power too.
          await revokeUserApiCredentials(tx, resolvedParams.id);
        }
        return promoted;
      });
    } else {
      [updatedUser] = await applyChanges(db);
    }

    if (!updatedUser) {
      return NextResponse.json(
        { success: false, error: 'User not found' },
        { status: 404 }
      );
    }
    
    // A demoted super admin must not keep acting through live impersonation sessions.
    if (before?.role === 'super_admin' && updatedUser.role !== 'super_admin') {
      await db.delete(session).where(eq(session.impersonatedBy, resolvedParams.id));
    }

    await logAdminEvent(currentAdmin.id, 'user_updated', resolvedParams.id, 'user', resolvedParams.id, {
      changedFields: Object.keys(changes),
      previousRole: before?.role ?? null,
      newRole: updatedUser.role ?? null,
    });
    return NextResponse.json({
      success: true,
      data: updatedUser
    });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error('Admin user PUT error:', safeErrorFields(error));
    return NextResponse.json(
      { success: false, error: 'Failed to update user' },
      { status: error instanceof Error && error.message === 'Admin privileges required' ? 403 : 500 }
    );
  }
}

const SOLE_OWNER_MESSAGE = 'User is the only owner of an organization with other members. Transfer ownership or delete the organization first.';

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  // Organizations already deleted by this request; reported even when a later step fails.
  const deletedOrganizationIds: string[] = [];
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;

    // Prevent self-deletion
    const currentAdmin = await getCurrentUser();
    if (!currentAdmin) throw new Error('Authentication required');
    if (resolvedParams.id === currentAdmin.id) {
      return NextResponse.json(
        { success: false, error: 'Cannot delete your own account' },
        { status: 400 }
      );
    }

    // Destructive and irreversible: never from an impersonated session, and rate limited per admin.
    if (await isImpersonatedSession()) {
      return NextResponse.json({ success: false, error: 'Stop impersonating before deleting users' }, { status: 403 });
    }
    const deleteLimit = await checkAdminRateLimit(currentAdmin.id, 'delete_user', 10, 10 * 60 * 1000);
    if (!deleteLimit.allowed) {
      return NextResponse.json({ success: false, error: 'Too many deletions. Try again later.' }, { status: 429 });
    }

    // Verify user exists before attempting deletion
    if (!isUuid((await params).id)) return NextResponse.json({ error: "User not found" }, { status: 404 });
    const [targetUser] = await db
      .select({ id: user.id, email: user.email })
      .from(user)
      .where(eq(user.id, resolvedParams.id))
      .limit(1);

    if (!targetUser) {
      return NextResponse.json(
        { success: false, error: 'User not found' },
        { status: 404 }
      );
    }

    const userId = resolvedParams.id;

    // Deleting the only owner of an organization that still has other members would
    // leave it with nobody able to manage it. Refuse until that organization is deleted.
    const soleOwned = await soleOwnedOrganization(userId);
    if (soleOwned) {
      return NextResponse.json({ success: false, error: SOLE_OWNER_MESSAGE }, { status: 409 });
    }

    // Organizations where this user is the only member are deleted with the user; the dialog lists them to confirm.
    const read = await readJsonBody(request, undefined, { optional: true });
    if (read instanceof NextResponse) return read;
    const result = await deleteUserAccount({
      userId,
      actorUserId: currentAdmin.id,
      confirmedOrganizationIds: (read.body as { confirmDeleteOrganizationIds?: unknown }).confirmDeleteOrganizationIds,
      deletedOrganizationIds,
      onOrganizationRequested: async (org, requested) => {
        try {
          await logAdminEvent(currentAdmin.id, 'organization_deletion_requested', org.id, 'organization', org.id, {
            organizationName: org.name, reason: 'sole_member_user_deleted', userId, purgeAfter: requested.purgeAfter.toISOString(), billing: requested.billing,
          });
        } catch (error) {
          console.error('Failed to audit organization deletion:', safeErrorFields(error));
        }
      },
      audit: (tx) => logAdminEvent(currentAdmin.id, 'user_deleted', userId, 'user', userId, {
        targetEmail: targetUser.email,
        ...(deletedOrganizationIds.length ? { deletedOrganizationIds } : {}),
      }, tx),
    });
    if (!result.ok && result.reason === 'confirm_organizations') {
      return NextResponse.json(
        {
          success: false,
          code: 'confirm_organization_deletion',
          error: result.changed
            ? `${result.changed.name}: ${result.changed.message}. Review the list and confirm again.`
            : 'Deleting this user also deletes the organizations they are the only member of. Confirm them first.',
          organizations: result.organizations,
          // Earlier organizations in this request are already pending; say so, the user is kept.
          ...(result.changed ? { deletedOrganizationIds } : {}),
        },
        { status: 409 }
      );
    }
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.reason === 'sole_owner' ? SOLE_OWNER_MESSAGE : result.message, ...(deletedOrganizationIds.length ? { deletedOrganizationIds } : {}) }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      data: { message: 'User deleted successfully' }
    });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error('Admin user DELETE error:', safeErrorFields(error));
    return NextResponse.json(
      { success: false, error: 'Failed to delete user', ...(deletedOrganizationIds.length ? { deletedOrganizationIds } : {}) },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const { action, organizationId } = body;
    
    if (action === 'impersonate') {
      // Nested impersonation would record the impersonated admin, not the real one, as the actor.
      if (await isImpersonatedSession()) {
        return NextResponse.json(
          { success: false, error: 'Stop the current impersonation first' },
          { status: 400 }
        );
      }

      // Get current admin session
      const sessionData = await auth.api.getSession({
        headers: await headers(),
      });
      
      if (!sessionData?.session?.id) {
        return NextResponse.json(
          { success: false, error: 'No active session' },
          { status: 401 }
        );
      }

      // Prevent super admins from impersonating themselves
      if (sessionData.user.id === resolvedParams.id) {
        return NextResponse.json(
          { success: false, error: 'You cannot impersonate yourself' },
          { status: 400 }
        );
      }

      // Rate limiting for impersonation operations (max 20 per 5 minutes)
      const rateLimitCheck = await checkAdminRateLimit(sessionData.user.id, 'impersonate', 20);
      if (!rateLimitCheck.allowed) {
        return NextResponse.json(
          { 
            success: false, 
            error: 'Rate limit exceeded for impersonation operations',
            resetTime: rateLimitCheck.resetTime 
          },
          { status: 429 }
        );
      }

      // Verify target user exists
      if (!isUuid((await params).id)) return NextResponse.json({ error: "User not found" }, { status: 404 });
      // The target row stays locked until the session switch commits, so a concurrent promotion either
      // finishes first (and is seen below) or waits and then signs this session out with the user's others.
      const outcome = await db.transaction(async (tx) => {
        const [targetUser] = await tx
          .select()
          .from(user)
          .where(eq(user.id, resolvedParams.id))
          .limit(1)
          .for('update');
      
        if (!targetUser) {
          return NextResponse.json(
            { success: false, error: 'Target user not found' },
            { status: 404 }
          );
        }

        // Acting as another super admin would skip their two-factor check and file admin actions under their name.
        if (targetUser.role === 'super_admin') {
          return NextResponse.json(
            { success: false, error: 'Super admins cannot be impersonated' },
            { status: 403 }
          );
        }

        // Note: We don't create defaults during impersonation
        // This allows admins to impersonate invited users without creating unwanted organizations

        // Update session to impersonate the target user
        // Store the original user ID in impersonatedBy field and optionally set organization context
        const impersonated = await tx
          .update(session)
          .set({
            userId: targetUser.id,
            impersonatedBy: sessionData.user.id,
            activeOrganizationId: organizationId || null, // Set specific organization if provided
            activeProjectId: null, // Clear project context to force default project selection
            updatedAt: new Date()
          })
          // Only from a session that is not already impersonating: atomic with the check above.
          .where(and(eq(session.token, sessionData.session.token), isNull(session.impersonatedBy)))
          .returning({ id: session.id });
        if (!impersonated.length) {
          return NextResponse.json(
            { success: false, error: 'Stop the current impersonation first' },
            { status: 400 }
          );
        }
        return targetUser;
      });
      if (outcome instanceof NextResponse) return outcome;
      const targetUser = outcome;
      
      // Log the impersonation event for audit trail
      await logImpersonationEvent(
        sessionData.user.id,
        targetUser.id,
        'start',
        {
          targetUserName: targetUser.name,
          targetUserEmail: targetUser.email,
          sessionToken: sessionData.session.token.substring(0, 8) + '...' // Log only partial token for security
        }
      );
      
      return NextResponse.json({
        success: true,
        data: {
          message: `Now impersonating ${targetUser.name}`,
          impersonatedUser: {
            id: targetUser.id,
            name: targetUser.name,
            email: targetUser.email
          }
        }
      });
    }
    
    if (action === 'stop-impersonation') {
      // Get current session
      const sessionData = await auth.api.getSession({
        headers: await headers(),
      });
      
      if (!sessionData?.session?.id) {
        return NextResponse.json(
          { success: false, error: 'No active session' },
          { status: 401 }
        );
      }

      // Get current session data to find original user
      const [currentSession] = await db
        .select()
        .from(session)
        .where(eq(session.token, sessionData.session.token))
        .limit(1);

      if (!currentSession?.impersonatedBy) {
        return NextResponse.json(
          { success: false, error: 'Not currently impersonating' },
          { status: 400 }
        );
      }

      // Log the stop impersonation event before restoring session
      await logImpersonationEvent(
        currentSession.impersonatedBy,
        currentSession.userId,
        'stop',
        {
          sessionToken: sessionData.session.token.substring(0, 8) + '...' // Log only partial token for security
        }
      );

      // Query admin's original organization context from their most recent non-impersonated session
      // This allows us to restore the admin to their original context (security fix)
      const [adminSession] = await db
        .select({ activeOrganizationId: session.activeOrganizationId })
        .from(session)
        .where(eq(session.userId, currentSession.impersonatedBy))
        .limit(1);

      // Restore original user session with admin's org context
      // This ensures the admin returns to their correct organization context
      await db
        .update(session)
        .set({
          userId: currentSession.impersonatedBy,
          impersonatedBy: null,
          activeOrganizationId: adminSession?.activeOrganizationId || null, // Restore admin's org context
          activeProjectId: null, // Clear project context to force admin's default project
          updatedAt: new Date()
        })
        .where(eq(session.token, sessionData.session.token));
      
      return NextResponse.json({
        success: true,
        data: {
          message: 'Impersonation stopped, returned to admin account'
        }
      });
    }
    
    return NextResponse.json(
      { success: false, error: 'Invalid action' },
      { status: 400 }
    );
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error('Admin user POST error:', safeErrorFields(error));
    return NextResponse.json(
      { success: false, error: 'Failed to perform action' },
      { status: 500 }
    );
  }
}