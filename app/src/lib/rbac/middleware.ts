/**
 * Unified RBAC Middleware System
 *
 * Single source of truth for:
 * - Permission checking (server & client)
 * - Permission enforcement on API routes
 * - Authentication middleware
 * - Rate limiting
 *
 * This replaces both middleware.ts and permission-middleware.ts following DRY principle
 */

import { cache } from "react";
import { safeErrorFields } from "@/lib/log-safe-error";
import { NextRequest, NextResponse } from "next/server";
import { headers } from "next/headers";
import { db } from "@/utils/db";
import { member, organization, projectMembers, projects, session } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { auth } from "@/utils/auth";
import {
  Role,
  hasPermission as checkPermission,
  PENDING_DELETION_ALLOWED_ACTIONS,
  PermissionContext,
  statement,
} from "./permissions";
import { normalizeRole } from "./role-normalizer";
import { resolveEffectiveProjectRole } from "./effective-project-role";
import { isSuperAdmin } from "./super-admin";
import { getClientIP } from "@/lib/session-security";
import { logAuditEvent } from "@/lib/audit-logger";
import { getCachedAuthSession } from "@/lib/session-cache";
import { isOrgPendingDeletion, isProjectDeleted, OrgPendingDeletionError, pendingDeletionResponse } from "@/lib/deletion/org-state";

// getCachedAuthSession imported from session-cache.ts (DRY principle)

// ============================================================================
// OPTIMIZED PERMISSION CHECK - Uses context from requireProjectContext
// ============================================================================

/**
 * Optimized permission check that uses context already fetched by requireProjectContext.
 * 
 * This avoids 5-8 duplicate database queries that happen when using hasPermission()
 * after requireProjectContext(), since both functions query the same data.
 * 
 * PERFORMANCE: Use this instead of hasPermission() in API routes that already
 * call requireProjectContext(), reducing DB round-trips from ~12 to ~2 per request.
 * 
 * @param resource - The resource type (e.g., 'test', 'job', 'monitor')
 * @param action - The action to check (e.g., 'view', 'create', 'update', 'delete')
 * @param context - Context from requireProjectContext: { userId, project, organizationId }
 * @param assignedProjectIds - Optional: User's assigned project IDs (for PROJECT_EDITOR/ADMIN)
 *                             If not provided, assumes user is assigned to current project
 * @returns true if user has permission
 */
export function checkPermissionWithContext(
  resource: keyof typeof statement,
  action: string,
  context: {
    userId: string;
    organizationId: string;
    /** Required (not optional) so a hand-built context cannot silently skip the pending-deletion guard. */
    orgPendingDeletion: boolean;
    project: {
      id: string;
      userRole: string;
    };
  },
  options?: {
    assignedProjectIds?: string[];
    resourceCreatorId?: string;
  }
): boolean {
  // Convert role string to Role enum using existing normalizeRole
  const role = normalizeRole(context.project.userRole);
  
  // Build permission context
  const permissionContext: PermissionContext = {
    userId: context.userId,
    role,
    organizationId: context.organizationId,
    projectId: context.project.id,
    // If assignedProjectIds not provided, assume user is assigned to current project
    // This is a safe assumption for org-level roles (OWNER/ADMIN) as they have full access
    // For project-level roles, they wouldn't have access without being assigned
    assignedProjectIds: options?.assignedProjectIds ?? [context.project.id],
    resourceCreatorId: options?.resourceCreatorId,
    orgPendingDeletion: context.orgPendingDeletion,
  };

  return checkPermission(permissionContext, resource, action);
}

// ============================================================================
// PERMISSION CHECKING - Core Functions
// ============================================================================

/**
 * Get the effective user ID, handling impersonation.
 * When a super admin impersonates a user, the session table's userId field
 * contains the impersonated user, while impersonatedBy contains the admin.
 * 
 * @param authSession - The auth session from Better Auth
 * @returns The effective user ID (impersonated user if active, otherwise session user)
 */
async function getEffectiveUserId(
  authSession: { user: { id: string }; session: { token: string } }
): Promise<string> {
  try {
    // Query the session table to check for impersonation
    const [dbSession] = await db
      .select({
        userId: session.userId,
        impersonatedBy: session.impersonatedBy,
      })
      .from(session)
      .where(eq(session.token, authSession.session.token))
      .limit(1);

    // If impersonation is active, use the impersonated user's ID
    // The session.userId contains the impersonated user when impersonatedBy is set
    if (dbSession?.impersonatedBy) {
      return dbSession.userId;
    }

    // No impersonation - use the auth session's user ID
    return authSession.user.id;
  } catch (error) {
    console.error("Error checking impersonation state:", safeErrorFields(error));
    // On error, fall back to auth session user ID (safer default)
    return authSession.user.id;
  }
}

/**
 * Check if a user has a specific permission
 * 
 * SECURITY: This function properly handles impersonation by using the effective
 * user ID (the impersonated user) for all permission checks, not the admin who
 * initiated the impersonation.
 */
export async function hasPermission(
  resource: keyof typeof statement,
  action: string,
  context?: Partial<PermissionContext>
): Promise<boolean> {
  try {
    // Use cached session to avoid duplicate DB round-trips in Docker
    const authSession = await getCachedAuthSession();

    if (!authSession) {
      return false;
    }

    // Get the effective user ID (handles impersonation)
    // This ensures permission checks use the impersonated user, not the admin
    const effectiveUserId = await getEffectiveUserId(authSession);

    // SECURITY: Enforce organization membership for all org-scoped requests
    // This prevents cross-tenant IDOR attacks where authenticated users
    // could access resources from organizations they don't belong to
    if (context?.organizationId) {
      const isSA = await isSuperAdmin(effectiveUserId);
      if (!isSA) {
        const orgRole = await getUserOrgRole(effectiveUserId, context.organizationId);
        if (!orgRole) {
          // User is not a member of this organization - deny access
          return false;
        }
      }
    }

    // Use custom RBAC permission system
    // Note: Better Auth provides session management and organization context,
    // but permission checks are handled by our custom RBAC implementation
    // which provides fine-grained control over resources and actions
    const userRole = await getUserRole(
      effectiveUserId,
      context?.organizationId
    );
    const assignedProjects =
      context?.assignedProjectIds ||
      (await getUserAssignedProjects(effectiveUserId));

    const cappedRole = await capRoleToProjectMembership(effectiveUserId, userRole, context?.projectId);
    if (!cappedRole) return false;

    const permissionContext: PermissionContext = {
      userId: effectiveUserId,
      role: cappedRole,
      organizationId: context?.organizationId,
      projectId: context?.projectId,
      assignedProjectIds: assignedProjects,
      resourceCreatorId: context?.resourceCreatorId,
      // A soft-deleted project is read-only like a pending organization (id-based routes do not go through the active-project context).
      orgPendingDeletion: (await isOrgPendingDeletion(context?.organizationId, { fresh: !PENDING_DELETION_ALLOWED_ACTIONS.has(action) })) || (await isProjectDeleted(context?.projectId, { fresh: !PENDING_DELETION_ALLOWED_ACTIONS.has(action) })),
    };

    return checkPermission(permissionContext, resource, action);
  } catch (error) {
    console.error("Error checking permission:", safeErrorFields(error));
    return false;
  }
}

/**
 * Apply the lower-of-two rule to a project-scoped permission check: a project-limited
 * org role is capped by the user's project_members role for that project. With no row the
 * member has no access to that project at all: null, and the caller denies.
 */
async function capRoleToProjectMembership(
  userId: string,
  role: Role,
  projectId: string | undefined,
): Promise<Role | null> {
  if (!projectId || (role !== Role.PROJECT_ADMIN && role !== Role.PROJECT_EDITOR)) return role;
  const [row] = await db
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .limit(1);
  return resolveEffectiveProjectRole(role, row?.role);
}

/**
 * Check if a specific user has a permission without reading from session state.
 *
 * This is required for Bearer-token authenticated API routes where identity is
 * resolved via API key rather than cookie session.
 */
export async function hasPermissionForUser(
  userId: string,
  resource: keyof typeof statement,
  action: string,
  context?: Partial<PermissionContext>
): Promise<boolean> {
  try {
    // SECURITY: a resource-scoped check whose org is missing (legacy null-org rows) must not
    // fall through to the default project_viewer role, which skips the membership check.
    if (context && "organizationId" in context && !context.organizationId) {
      return false;
    }
    // SECURITY: Enforce organization membership for all org-scoped requests
    if (context?.organizationId) {
      const isSA = await isSuperAdmin(userId);
      if (!isSA) {
        const orgRole = await getUserOrgRole(userId, context.organizationId);
        if (!orgRole) {
          return false;
        }
      }
    }

    const userRole = await getUserRole(userId, context?.organizationId);
    const assignedProjects =
      context?.assignedProjectIds || (await getUserAssignedProjects(userId));

    const cappedRole = await capRoleToProjectMembership(userId, userRole, context?.projectId);
    if (!cappedRole) return false;

    const permissionContext: PermissionContext = {
      userId,
      role: cappedRole,
      organizationId: context?.organizationId,
      projectId: context?.projectId,
      assignedProjectIds: assignedProjects,
      resourceCreatorId: context?.resourceCreatorId,
      // A soft-deleted project is read-only like a pending organization (id-based routes do not go through the active-project context).
      orgPendingDeletion: (await isOrgPendingDeletion(context?.organizationId, { fresh: !PENDING_DELETION_ALLOWED_ACTIONS.has(action) })) || (await isProjectDeleted(context?.projectId, { fresh: !PENDING_DELETION_ALLOWED_ACTIONS.has(action) })),
    };

    return checkPermission(permissionContext, resource, action);
  } catch (error) {
    console.error("Error checking permission for user:", safeErrorFields(error));
    return false;
  }
}

/**
 * Response for a denied permission check on a tenant-owned resource that exists.
 * A caller with no standing in the resource's organization gets the same 404 as a
 * missing id (no existence oracle); a member of that organization lacking the
 * permission gets 403.
 */
export async function forbiddenOrNotFound(
  userId: string,
  organizationId: string | null | undefined,
  forbiddenMessage: string,
  notFoundMessage: string,
): Promise<NextResponse> {
  const hasStanding =
    !!organizationId &&
    ((await isSuperAdmin(userId)) || !!(await getUserOrgRole(userId, organizationId)));
  if (!hasStanding) return NextResponse.json({ error: notFoundMessage }, { status: 404 });
  // A member of an organization pending deletion learns why the write was refused.
  if (await isOrgPendingDeletion(organizationId)) return pendingDeletionResponse();
  return NextResponse.json({ error: forbiddenMessage }, { status: 403 });
}

/**
 * True when a denial of this action is caused by the organization pending deletion and the caller is a member (so the
 * state is not revealed to outsiders). Only called after a denial, so it adds nothing to the allowed path.
 */
async function deniedByPendingDeletion(userId: string, organizationId: string | undefined, action: string): Promise<boolean> {
  if (!organizationId || PENDING_DELETION_ALLOWED_ACTIONS.has(action)) return false;
  if (!(await isOrgPendingDeletion(organizationId))) return false;
  return (await isSuperAdmin(userId)) || !!(await getUserOrgRole(userId, organizationId));
}

// ============================================================================
// PROJECT PERMISSION CONTEXT RESOLUTION
// ============================================================================

/**
 * Permission context returned by resolveProjectPermissionContext.
 * Compatible with checkPermissionWithContext() for O(1) sync permission checks.
 */
export interface ProjectPermissionContext {
  userId: string;
  organizationId: string;
  orgPendingDeletion: boolean;
  project: { id: string; userRole: string };
}

/**
 * Resolve user's permission context for a specific project in 2-3 DB queries.
 *
 * This replaces the N+1 pattern of calling hasPermissionForUser() multiple times
 * (each doing 3-4 DB queries). After calling this once, all subsequent permission
 * checks via checkPermissionWithContext() are O(1) sync operations.
 *
 * DB queries:
 *   1. Project lookup (verifies existence, gets organizationId)
 *   2. Super admin check OR org membership + role
 *   3. Project membership (only for project-limited org roles)
 *
 * Role resolution follows the same logic as requireProjectContext() in project-context.ts:
 *   - SUPER_ADMIN: full access
 *   - ORG_OWNER / ORG_ADMIN: org-level role used directly
 *   - Regular org member: the lower of the org role and the projectMembers role. A project-limited
 *     member (project_editor/project_admin) with no projectMembers row gets null (no access);
 *     only an org-wide project_viewer keeps viewer on unassigned projects.
 *
 * @returns Context for checkPermissionWithContext(), or null if project doesn't
 *          exist or user isn't an organization member (and not a super admin).
 */
export async function resolveProjectPermissionContext(
  userId: string,
  projectId: string,
  /** `requireMembership`: resolve a super admin from their real membership only (null without one). */
  options?: { requireMembership?: boolean },
): Promise<ProjectPermissionContext | null> {
  // 1. Verify project exists and get org ID (1 DB query)
  // One join, no extra round trip: the organization's pending-deletion flag rides on the project lookup.
  const [project] = await db
    .select({ id: projects.id, organizationId: projects.organizationId, pending: organization.deletionRequestedAt })
    .from(projects)
    .innerJoin(organization, eq(organization.id, projects.organizationId))
    .where(and(eq(projects.id, projectId), eq(projects.status, "active")))
    .limit(1);

  if (!project) return null;
  const orgPendingDeletion = !!project.pending;

  // 2. Check super admin status (1 DB query)
  const isSA = !options?.requireMembership && (await isSuperAdmin(userId));
  if (isSA) {
    return {
      userId,
      organizationId: project.organizationId,
      orgPendingDeletion,
      project: { id: projectId, userRole: Role.SUPER_ADMIN },
    };
  }

  // 3. Check org membership and get org-level role (1 DB query)
  const orgRole = await getUserOrgRole(userId, project.organizationId);
  if (!orgRole) return null; // Not an org member — deny all access

  // 4. Org-wide roles bypass project membership
  if (orgRole === Role.ORG_OWNER || orgRole === Role.ORG_ADMIN) {
    return {
      userId,
      organizationId: project.organizationId,
      orgPendingDeletion,
      project: { id: projectId, userRole: orgRole },
    };
  }

  // 5. For project-limited org roles, resolve project-level role (1 DB query)
  const [projectMember] = await db
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, userId),
      ),
    )
    .limit(1);

  // A project-limited member without an assignment has no access to this project.
  const effectiveRole = resolveEffectiveProjectRole(orgRole, projectMember?.role);
  if (!effectiveRole) return null;

  return {
    userId,
    organizationId: project.organizationId,
    orgPendingDeletion,
    project: { id: projectId, userRole: effectiveRole },
  };
}

// ============================================================================
// RUN CANCELLATION PERMISSIONS
// ============================================================================

/**
 * Check if user can cancel runs in a project (with organization context)
 * Used in API routes to ensure proper role checking with organization context
 *
 * Permission rules:
 * - ORG_OWNER/ORG_ADMIN can cancel runs in any project of their organization
 * - PROJECT_ADMIN/PROJECT_EDITOR can cancel runs in their assigned projects
 * - PROJECT_VIEWER cannot cancel runs
 */
export async function canCancelRunInProject(
  userId: string,
  projectId: string | null,
  organizationId: string
): Promise<boolean> {
  try {
    if (await isSuperAdmin(userId)) return true;

    // Check organization role first
    const userRole = await getUserOrgRole(userId, organizationId);
    if (userRole === Role.ORG_OWNER || userRole === Role.ORG_ADMIN) {
      return true; // Org-level admins can cancel runs in any project
    }

    // If no project context, check if user has any elevated role in the org
    if (!projectId) {
      // For org-scoped operations without a specific project,
      // only org admins can cancel
      return false;
    }

    // For other roles, check project-level membership
    const projectMember = await db
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, userId)
        )
      )
      .limit(1);

    if (!projectMember.length) {
      return false; // User is not a member of this project
    }

    const projectRole = resolveEffectiveProjectRole(userRole, projectMember[0].role);
    // PROJECT_ADMIN and PROJECT_EDITOR can cancel runs
    return (
      projectRole === Role.PROJECT_ADMIN || projectRole === Role.PROJECT_EDITOR
    );
  } catch {
    return false;
  }
}

// ============================================================================
// REQUIRE FUNCTIONS - Throw error if not authorized
// ============================================================================

/**
 * Require a specific permission - throws error if not authorized
 */
export async function requirePermission(
  resource: keyof typeof statement,
  action: string,
  context?: Partial<PermissionContext>
): Promise<void> {
  const hasAccess = await hasPermission(resource, action, context);

  if (!hasAccess) {
    throw new Error(`Access denied: Missing permission ${resource}:${action}`);
  }
}

/**
 * Require permissions for multiple resources
 */
export async function requirePermissions(
  permissions: Record<string, string[]>,
  context?: { organizationId?: string; projectId?: string }
): Promise<{ userId: string; user: SessionUser }> {
  const authResult = await requireAuth();

  try {
    // Check all required permissions using custom RBAC system
    for (const [resource, actions] of Object.entries(permissions)) {
      for (const action of actions) {
        const hasAccess = await hasPermission(
          resource as keyof typeof statement,
          action,
          context
        );
        if (!hasAccess) {
          if (await deniedByPendingDeletion(authResult.userId, context?.organizationId, action)) throw new OrgPendingDeletionError();
          throw new Error(
            `Access denied: Missing ${resource}:${action} permission`
          );
        }
      }
    }

    return authResult;
  } catch (error) {
    if (error instanceof OrgPendingDeletionError) throw error;
    throw new Error(
      `Permission check failed: ${
        error instanceof Error ? error.message : "Unknown error"
      }`
    );
  }
}

/**
 * Require authentication
 * 
 * SECURITY: This function properly handles impersonation by returning the
 * effective user ID (the impersonated user) when a super admin is impersonating.
 */
export async function requireAuth(): Promise<{
  userId: string;
  user: SessionUser;
}> {
  // Use cached session to avoid duplicate DB round-trips in Docker
  const authSession = await getCachedAuthSession();

  if (!authSession) {
    throw new Error("Authentication required");
  }

  // Get the effective user ID (handles impersonation)
  const effectiveUserId = await getEffectiveUserId(authSession);

  // Return the effective user ID and the session user data
  // Note: The user object still contains the original session data for display purposes,
  // but the userId is the effective (potentially impersonated) user
  return {
    userId: effectiveUserId,
    user: authSession.user,
  };
}

/**
 * True when the current browser session is a super-admin impersonating another user. Credential-minting
 * actions must refuse in that state: the resulting key would belong to the impersonated user and outlive the
 * impersonation. Fails closed (reports true) when the state cannot be determined.
 */
export async function isImpersonatedSession(): Promise<boolean> {
  return (await getImpersonationState()) !== "none";
}

/**
 * Like isImpersonatedSession, but reports "unknown" when the lookup failed so callers can return a
 * retryable error instead of an impersonation message. Callers must still refuse on "unknown".
 */
export async function getImpersonationState(): Promise<"none" | "impersonated" | "unknown"> {
  try {
    const authSession = await getCachedAuthSession();
    // No usable session (signed out or suspended): refuse, consistent with failing closed.
    if (!authSession) return "impersonated";
    // The auth session may already carry the flag; honour it without waiting for the lookup.
    if ((authSession.session as { impersonatedBy?: string | null }).impersonatedBy) return "impersonated";
    const [dbSession] = await db
      .select({ impersonatedBy: session.impersonatedBy })
      .from(session)
      .where(eq(session.token, authSession.session.token))
      .limit(1);
    return dbSession?.impersonatedBy ? "impersonated" : "none";
  } catch (error) {
    // Fail closed, but leave a trace: callers show a generic refusal, so this is the only clue to a DB problem.
    // Log only the error's name and code: drizzle's message embeds the failed query's parameters, and here that
    // parameter is the caller's live session token.
    console.error(
      "Could not determine impersonation state; refusing the request:",
      safeErrorFields(error),
    );
    return "unknown";
  }
}

/**
 * Require super admin privileges
 */
export async function requireSuperAdmin(): Promise<{
  userId: string;
  error?: string;
}> {
  try {
    // Use cached session to avoid duplicate DB round-trips in Docker
    const session = await getCachedAuthSession();

    if (!session) {
      return { userId: "", error: "Authentication required" };
    }

    const isSA = await isSuperAdmin(session.user.id);
    if (!isSA) {
      return { userId: "", error: "Super admin privileges required" };
    }

    return { userId: session.user.id };
  } catch (error) {
    console.error("Error in requireSuperAdmin:", safeErrorFields(error));
    return { userId: "", error: "Authentication failed" };
  }
}

// ============================================================================
// ROLE RETRIEVAL
// ============================================================================

/**
 * Get user's role (prioritizes organization membership role)
 */
async function loadUserRole(
  userId: string,
  organizationId?: string
): Promise<Role> {
  const isSA = await isSuperAdmin(userId);
  if (isSA) {
    return Role.SUPER_ADMIN;
  }

  if (organizationId) {
    const orgRole = await getUserOrgRole(userId, organizationId);
    if (orgRole) return orgRole;
  }

  return Role.PROJECT_VIEWER;
}

/**
 * Get user's organization role
 */
async function loadUserOrgRole(
  userId: string,
  organizationId: string
): Promise<Role | null> {
  const memberRecord = await db
    .select({ role: member.role })
    .from(member)
    .where(
      and(eq(member.userId, userId), eq(member.organizationId, organizationId))
    )
    .limit(1);

  if (memberRecord.length === 0) {
    return null;
  }

  return normalizeRole(memberRecord[0].role);
}

/**
 * Get user's assigned project IDs
 */
export async function getUserAssignedProjects(
  userId: string
): Promise<string[]> {
  const projectAssignments = await db
    .select({ projectId: projectMembers.projectId })
    .from(projectMembers)
    .where(eq(projectMembers.userId, userId));

  return projectAssignments.map((p) => p.projectId);
}

/**
 * Build permission context
 */
export async function buildPermissionContext(
  userId: string,
  organizationId?: string,
  projectId?: string
): Promise<PermissionContext> {
  const role = await getUserRole(userId, organizationId);
  const assignedProjectIds =
    role === Role.PROJECT_EDITOR || role === Role.PROJECT_ADMIN
      ? await getUserAssignedProjects(userId)
      : [];

  return {
    userId,
    role,
    organizationId,
    projectId,
    assignedProjectIds,
  };
}

// ============================================================================
// USER SESSION TYPE
// ============================================================================

export interface SessionUser {
  id: string;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  role?: string | null;
  emailVerified?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
  banned?: boolean | null;
  banReason?: string | null;
  banExpires?: Date | null;
}

// ============================================================================
// PERMISSION DEFINITION FOR API ROUTES
// ============================================================================

export interface ApiPermission {
  resource: keyof typeof statement;
  actions: string[];
  context?: {
    organizationId?: string;
    projectId?: string;
    resourceCreatorId?: string;
  };
}

// ============================================================================
// MIDDLEWARE WRAPPERS FOR API ROUTES
// ============================================================================

/**
 * Generic middleware to enforce permissions on API routes
 */
export function withPermissions(
  permissions: ApiPermission | ApiPermission[],
  options: {
    requireAll?: boolean;
    auditAction?: string;
  } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const startTime = Date.now();
    let userId: string | undefined;
    let hasAccess = false;

    try {
      const authResult = await requireAuth();
      userId = authResult.userId;

      const permissionArray = Array.isArray(permissions)
        ? permissions
        : [permissions];

      const permissionResults = await Promise.all(
        permissionArray.map(async (permission) => {
          const result = await hasPermission(
            permission.resource,
            permission.actions[0],
            permission.context
          );
          return result;
        })
      );

      hasAccess = options.requireAll
        ? permissionResults.every((result) => result)
        : permissionResults.some((result) => result);

      if (!hasAccess) {
        await logAuditEvent({
          userId,
          action: options.auditAction || "unauthorized_access_attempt",
          resource: permissionArray[0]?.resource || "unknown",
          metadata: {
            url: req.url,
            method: req.method,
            permissions: permissionArray,
            userAgent: req.headers.get("user-agent"),
            ip:
              req.headers.get("x-forwarded-for") ||
              req.headers.get("x-real-ip"),
          },
          success: false,
        });

        for (const permission of permissionArray) {
          if (await deniedByPendingDeletion(userId, permission.context?.organizationId, permission.actions[0])) return pendingDeletionResponse();
        }
        return NextResponse.json(
          { error: "Access denied: Insufficient permissions" },
          { status: 403 }
        );
      }

      await logAuditEvent({
        userId,
        action: options.auditAction || "api_access",
        resource: permissionArray[0]?.resource || "unknown",
        metadata: {
          url: req.url,
          method: req.method,
          duration: Date.now() - startTime,
        },
        success: true,
      });

      return await handler(req, {
        userId,
        user: authResult.user as unknown as Record<string, unknown>,
      });
    } catch (error) {
      if (userId) {
        await logAuditEvent({
          userId,
          action: "api_error",
          resource: "unknown",
          metadata: {
            url: req.url,
            method: req.method,
            error: safeErrorFields(error).message,
            duration: Date.now() - startTime,
          },
          success: false,
        });
      }

      console.error("Permission middleware error:", safeErrorFields(error));

      if (error instanceof Error) {
        if (error.message === "Authentication required") {
          return NextResponse.json(
            { error: "Authentication required" },
            { status: 401 }
          );
        }

        if (error.message.includes("Access denied")) {
          return NextResponse.json({ error: error.message }, { status: 403 });
        }
      }

      return NextResponse.json(
        { error: "Internal server error" },
        { status: 500 }
      );
    }
  };
}

// ============================================================================
// SPECIALIZED MIDDLEWARE FOR SPECIFIC RESOURCES
// ============================================================================

export function withOrganizationPermission(
  action: string,
  options: { auditAction?: string } = {}
) {
  return withPermissions(
    {
      resource: "organization",
      actions: [action],
      context: {},
    },
    options
  );
}

export function withProjectPermission(
  action: string,
  getProjectId: (req: NextRequest) => string | Promise<string>,
  options: { auditAction?: string } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const projectId = await getProjectId(req);

    return withPermissions(
      {
        resource: "project",
        actions: [action],
        context: { projectId },
      },
      options
    )(req, handler);
  };
}

export function withTestPermission(
  action: string,
  getProjectId: (req: NextRequest) => string | Promise<string>,
  options: { auditAction?: string } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const projectId = await getProjectId(req);

    return withPermissions(
      {
        resource: "test",
        actions: [action],
        context: { projectId },
      },
      options
    )(req, handler);
  };
}

export function withJobPermission(
  action: string,
  getProjectId: (req: NextRequest) => string | Promise<string>,
  options: { auditAction?: string } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const projectId = await getProjectId(req);

    return withPermissions(
      {
        resource: "job",
        actions: [action],
        context: { projectId },
      },
      options
    )(req, handler);
  };
}

export function withMonitorPermission(
  action: string,
  getProjectId: (req: NextRequest) => string | Promise<string>,
  options: { auditAction?: string } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const projectId = await getProjectId(req);

    return withPermissions(
      {
        resource: "monitor",
        actions: [action],
        context: { projectId },
      },
      options
    )(req, handler);
  };
}

export function withVariablePermission(
  action: string,
  getProjectId: (req: NextRequest) => string | Promise<string>,
  options: { auditAction?: string } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const projectId = await getProjectId(req);

    return withPermissions(
      {
        resource: "variable",
        actions: [action],
        context: { projectId },
      },
      options
    )(req, handler);
  };
}

export function withApiKeyPermission(
  action: string,
  getProjectId: (req: NextRequest) => string | Promise<string>,
  options: { auditAction?: string } = {}
) {
  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const projectId = await getProjectId(req);

    return withPermissions(
      {
        resource: "apiKey",
        actions: [action],
        context: { projectId },
      },
      options
    )(req, handler);
  };
}

export function withSystemAdminPermission(
  action: string,
  options: { auditAction?: string } = {}
) {
  return withPermissions(
    {
      resource: "system",
      actions: [action],
      context: {},
    },
    options
  );
}

// ============================================================================
// RATE LIMITING MIDDLEWARE
// ============================================================================

/**
 * In-memory rate limit middleware for API routes.
 * 
 * NOTE: This uses a per-process in-memory Map, which means rate limits
 * are NOT shared across multiple server instances or serverless invocations.
 * For auth-critical endpoints (login, API key verification), use Redis-based
 * rate limiting from getRedisConnection() instead.
 * 
 * This is acceptable for endpoints that already have authentication checks
 * (e.g., secret decryption), where the rate limiter serves as defense-in-depth
 * rather than the primary security control.
 */
export function withRateLimit(
  maxRequests: number,
  windowMs: number,
  options: { auditAction?: string } = {}
) {
  // Per-process rate limit store. See function JSDoc for limitations.
  const requests = new Map<string, { count: number; resetTime: number }>();

  return async (
    req: NextRequest,
    handler: (
      req: NextRequest,
      context: { userId: string; user: Record<string, unknown> }
    ) => Promise<NextResponse>
  ): Promise<NextResponse> => {
    const clientId = getClientIP(req.headers);

    const now = Date.now();
    const clientRequests = requests.get(clientId);

    if (clientRequests) {
      if (now > clientRequests.resetTime) {
        clientRequests.count = 1;
        clientRequests.resetTime = now + windowMs;
      } else if (clientRequests.count >= maxRequests) {
        await logAuditEvent({
          action: options.auditAction || "rate_limit_exceeded",
          resource: "api",
          metadata: {
            clientId,
            url: req.url,
            method: req.method,
          },
          success: false,
        });

        return NextResponse.json(
          { error: "Too many requests" },
          { status: 429, headers: { "Retry-After": String(Math.max(1, Math.ceil((clientRequests.resetTime - Date.now()) / 1000))) } }
        );
      } else {
        clientRequests.count++;
      }
    } else {
      requests.set(clientId, {
        count: 1,
        resetTime: now + windowMs,
      });
    }

    // Cleanup old entries
    if (Math.random() < 0.01) {
      for (const [key, value] of requests.entries()) {
        if (now > value.resetTime) {
          requests.delete(key);
        }
      }
    }

    // Auth failure may fall back to anonymous; handler failures must never replay.
    let context: { userId: string; user: Record<string, unknown> } = { userId: "anonymous", user: {} };
    try {
      const authResult = await requireAuth();
      context = {
        userId: authResult.userId,
        user: authResult.user as unknown as Record<string, unknown>,
      };
    } catch {
      // Anonymous callers still share the IP rate limit.
    }
    return handler(req, context);
  };
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

export function getProjectIdFromParams(params: { id: string }): string {
  return params.id;
}

export function getProjectIdFromUrl(req: NextRequest): string | null {
  const url = new URL(req.url);
  const pathParts = url.pathname.split("/");

  const projectsIndex = pathParts.indexOf("projects");
  if (projectsIndex !== -1 && pathParts.length > projectsIndex + 1) {
    return pathParts[projectsIndex + 1];
  }

  return null;
}

// ============================================================================
// ADMIN HELPERS
// ============================================================================

export async function isAdmin(organizationId?: string): Promise<boolean> {
  try {
    // Check if user has system-level admin permissions
    // If organizationId is provided, scope the check to that organization
    return await hasPermission("system", "manage_users", { organizationId });
  } catch {
    return false;
  }
}

export async function canEditProject(
  organizationId: string,
  projectId: string
): Promise<boolean> {
  return hasPermission("test", "update", { organizationId, projectId });
}

export async function canViewProject(
  organizationId: string,
  projectId: string
): Promise<boolean> {
  return hasPermission("project", "view", { organizationId, projectId });
}

export async function canPerformAdminOperation(
  operation:
    | "manage_users"
    | "view_users"
    | "impersonate_users"
    | "manage_organizations"
): Promise<boolean> {
  try {
    // Check system-level admin permissions using custom RBAC
    return await hasPermission("system", operation);
  } catch (error) {
    console.error("Admin permission check failed:", safeErrorFields(error));
    return false;
  }
}

// Memoized per page render (React.cache): the layout, page and their helpers ask for these several
// times. Each render gets its own scope, so nothing is shared between requests or users. Route
// handlers and server actions have no render scope, so they still call through every time.
export const getUserOrgRole = cache(loadUserOrgRole);
export const getUserRole = cache(loadUserRole);
