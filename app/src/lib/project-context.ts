/**
 * Clean Session-Based Project Context
 * No URL parameters, pure server-side session management
 */

import { auth } from "@/utils/auth";
import { PROJECT_HEADER } from "@/lib/project-header";
import { safeErrorFields } from "@/lib/log-safe-error";
import { headers } from "next/headers";
import { cache } from "react";
import { db } from "@/utils/db";
import {
  projects,
  projectMembers,
  session as sessionTable,
} from "@/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import {
  getActiveOrganization,
  getUserProjects,
  getSelectableProjects,
  getCurrentUser,
} from "./session";
import { getUserOrgRole } from "./rbac/middleware";
import { Role } from "./rbac/permissions";
import { roleToString } from "./rbac/role-normalizer";
import { resolveEffectiveProjectRole } from "./rbac/effective-project-role";
import { getCachedAuthSession } from "./session-cache";
import { getUnifiedAuthContext } from "./rbac/unified-auth";
import { isOrgPendingDeletion } from "./deletion/org-state";
import { createLogger } from "./logger/index";

const logger = createLogger({ module: "project-context" }) as {
  info: (data: unknown, message?: string) => void;
  error: (data: unknown, message?: string) => void;
};

// getCachedAuthSession imported from session-cache.ts (DRY principle)

export interface ProjectContext {
  id: string;
  name: string;
  slug?: string;
  organizationId: string;
  isDefault: boolean;
  userRole: string;
}

export interface ProjectAuthContext {
  userId: string;
  project: ProjectContext;
  organizationId: string;
  /** The organization is pending deletion: the permission layer makes it read-only. */
  orgPendingDeletion: boolean;
}

/**
 * Get current project context from session - single source of truth.
 * Memoized per page render: it can write the default project selection, and the layout and the page both
 * resolve it, so they must share one call (route handlers and server actions still call through).
 */
export const getCurrentProjectContext = cache(loadCurrentProjectContext);

async function loadCurrentProjectContext(): Promise<ProjectContext | null> {
  try {
    // Use cached session to avoid duplicate DB round-trips in Docker
    const sessionData = await getCachedAuthSession();

    if (!sessionData?.session?.token || !sessionData?.user?.id) {
      return null;
    }

    // Query the session table directly to get the activeProjectId and check for impersonation
    const sessionRecord = await db
      .select({
        activeProjectId: sessionTable.activeProjectId,
        activeOrganizationId: sessionTable.activeOrganizationId,
        userId: sessionTable.userId,
        impersonatedBy: sessionTable.impersonatedBy,
      })
      .from(sessionTable)
      .where(eq(sessionTable.token, sessionData.session.token))
      .limit(1);

    if (sessionRecord.length === 0) {
      return null;
    }

    const session = sessionRecord[0];

    // Use the impersonated user ID if impersonation is active, otherwise use the original user ID
    const currentUserId = session.impersonatedBy
      ? session.userId
      : sessionData.user.id;

    const activeProjectId = session.activeProjectId;

    if (!activeProjectId) {
      // No active project in session, try to set a default
      return await setDefaultProjectInSession(session);
    }

    const projectData = await db
      .select({
        id: projects.id,
        name: projects.name,
        slug: projects.slug,
        organizationId: projects.organizationId,
        isDefault: projects.isDefault,
      })
      .from(projects)
      .where(
        and(eq(projects.id, activeProjectId), eq(projects.status, "active"))
      )
      .limit(1);

    if (projectData.length === 0) {
      return await setDefaultProjectInSession(session);
    }

    const project = projectData[0];
    const activeOrganization = await getActiveOrganization();
    if (!activeOrganization || project.organizationId !== activeOrganization.id) {
      return await setDefaultProjectInSession(session);
    }

    // Get user's role using consistent role resolution
    // 1. First check organization role (primary source of truth)
    const orgRole = await getUserOrgRole(currentUserId, project.organizationId);

    if (!orgRole) {
      return await setDefaultProjectInSession(session);
    }

    // 2. For PROJECT_ADMIN and PROJECT_EDITOR, check project-specific access
    let finalRole: Role = orgRole;
    if (orgRole === Role.PROJECT_ADMIN || orgRole === Role.PROJECT_EDITOR) {
      const projectMember = await db
        .select({ role: projectMembers.role })
        .from(projectMembers)
        .where(
          and(
            eq(projectMembers.projectId, activeProjectId),
            eq(projectMembers.userId, currentUserId)
          )
        )
        .limit(1);

      finalRole =
        resolveEffectiveProjectRole(orgRole, projectMember[0]?.role) ?? Role.PROJECT_VIEWER;
    }

    // 3. Convert Role enum back to string using the normalizer
    const roleString = roleToString(finalRole);

    return {
      id: project.id,
      name: project.name,
      slug: project.slug || undefined,
      organizationId: project.organizationId,
      isDefault: project.isDefault,
      userRole: roleString,
    };
  } catch (error) {
    logger.error({ error: safeErrorFields(error) }, "Failed to get project context");
    return null;
  }
}

/**
 * Set a default project in session when no active project exists
 */
async function setDefaultProjectInSession(expectedSession: {
  activeOrganizationId: string | null;
  activeProjectId: string | null;
}): Promise<ProjectContext | null> {
  try {
    // Use cached session to avoid duplicate DB round-trips in Docker
    const sessionData = await getCachedAuthSession();

    if (!sessionData?.session?.token || !sessionData?.user?.id) {
      return null;
    }

    // Get current user (handles impersonation)
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return null;
    }

    const activeOrg = await getActiveOrganization();
    if (!activeOrg) {
      return null;
    }

    // An older request must not undo a newer organization/project selection.
    const selectDefaultProject = async (projectId: string) => {
      const updated = await db.update(sessionTable)
        .set({ activeOrganizationId: activeOrg.id, activeProjectId: projectId })
        .where(and(
          eq(sessionTable.token, sessionData.session.token),
          eq(sessionTable.userId, currentUser.id),
          expectedSession.activeOrganizationId === null
            ? isNull(sessionTable.activeOrganizationId)
            : eq(sessionTable.activeOrganizationId, expectedSession.activeOrganizationId),
          expectedSession.activeProjectId === null
            ? isNull(sessionTable.activeProjectId)
            : eq(sessionTable.activeProjectId, expectedSession.activeProjectId),
        )).returning({ id: sessionTable.id });
      return updated.length > 0;
    };

    const userProjects = await getUserProjects(currentUser.id, activeOrg.id);
    if (userProjects.length === 0) {
      // User has no projects in this organization
      // Try to find any active project in the organization and request access
      const orgProjects = await db
        .select({
          id: projects.id,
          name: projects.name,
          slug: projects.slug,
          organizationId: projects.organizationId,
          isDefault: projects.isDefault,
        })
        .from(projects)
        .where(
          and(
            eq(projects.organizationId, activeOrg.id),
            eq(projects.status, "active")
          )
        )
        .limit(1);

      if (orgProjects.length > 0) {
        // Check if user already has access to any project in this organization first
        const existingAccess = await db
          .select({ projectId: projectMembers.projectId })
          .from(projectMembers)
          .innerJoin(projects, eq(projectMembers.projectId, projects.id))
          .where(
            and(
              eq(projectMembers.userId, currentUser.id),
              eq(projects.organizationId, activeOrg.id),
              eq(projects.status, "active")
            )
          )
          .limit(1);

        // If user already has project access, they might have been added via invitation
        // Don't auto-assign - wait for proper project context to be established
        if (existingAccess.length > 0) {
          logger.info(
            { userId: currentUser.id, organizationId: activeOrg.id },
            "User already has project access; skipping auto-assignment",
          );
          return null;
        }

        // Auto-assign user to the first available project (usually the default)
        const projectToAssign = orgProjects[0];

        try {
          await db.insert(projectMembers).values({
            userId: currentUser.id,
            projectId: projectToAssign.id,
            role: "project_viewer", // Default to project viewer role
            createdAt: new Date(),
          });

          logger.info(
            {
              userId: currentUser.id,
              projectId: projectToAssign.id,
              organizationId: activeOrg.id,
            },
            "Auto-assigned user to project",
          );

          // Update session with this project
          if (!await selectDefaultProject(projectToAssign.id)) return null;

          return {
            id: projectToAssign.id,
            name: projectToAssign.name,
            slug: projectToAssign.slug || undefined,
            organizationId: projectToAssign.organizationId,
            isDefault: projectToAssign.isDefault,
            userRole: "project_viewer",
          };
        } catch (error: unknown) {
          // Handle duplicate key constraint violation gracefully
          const dbError = error as {
            constraint?: string;
            code?: string;
            message?: string;
          };
          if (
            dbError?.constraint === "project_members_uniqueUserProject" ||
            dbError?.code === "23505" ||
            dbError?.message?.includes("duplicate key")
          ) {
            logger.info(
              { userId: currentUser.id, projectId: projectToAssign.id },
              "User was already assigned to project",
            );

            // Update session anyway since they do have access
            if (!await selectDefaultProject(projectToAssign.id)) return null;

            return {
              id: projectToAssign.id,
              name: projectToAssign.name,
              slug: projectToAssign.slug || undefined,
              organizationId: projectToAssign.organizationId,
              isDefault: projectToAssign.isDefault,
              userRole: "project_viewer",
            };
          }

          logger.error(
            { error: safeErrorFields(error), userId: currentUser.id, projectId: projectToAssign.id },
            "Failed to auto-assign user to project",
          );
          return null;
        }
      }

      return null;
    }

    // Find default project or use first project
    const defaultProject =
      userProjects.find((p) => p.isDefault) || userProjects[0];

    // Update session with this project
    if (!await selectDefaultProject(defaultProject.id)) return null;

    return {
      id: defaultProject.id,
      name: defaultProject.name,
      slug: defaultProject.slug || undefined,
      organizationId: defaultProject.organizationId,
      isDefault: defaultProject.isDefault,
      userRole: defaultProject.role || "project_viewer",
    };
  } catch (error) {
    logger.error({ error: safeErrorFields(error) }, "Failed to set default project");
    return null;
  }
}

/**
 * Switch to a different project (updates session)
 */
export async function switchProject(
  projectId: string
): Promise<{ success: boolean; message?: string; project?: ProjectContext }> {
  try {
    // Use cached session to avoid duplicate DB round-trips in Docker
    const sessionData = await getCachedAuthSession();

    if (!sessionData?.session?.token || !sessionData?.user?.id) {
      return { success: false, message: "Not authenticated" };
    }

    // Get current user (handles impersonation)
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return { success: false, message: "Not authenticated" };
    }

    const [expectedSession] = await db.select({
      activeOrganizationId: sessionTable.activeOrganizationId,
      activeProjectId: sessionTable.activeProjectId,
    }).from(sessionTable).where(and(
      eq(sessionTable.token, sessionData.session.token), eq(sessionTable.userId, currentUser.id),
    )).limit(1);
    if (!expectedSession) return { success: false, message: "Not authenticated" };

    // Project membership, rather than the current tenant, determines whether a
    // project can be selected. This includes teams joined by invitation.
    const userProjects = await getSelectableProjects(currentUser.id);
    const targetProject = userProjects.find((p) => p.id === projectId);

    if (!targetProject) {
      return { success: false, message: "Project not found or access denied" };
    }

    // Select both scopes together so authorization and billing follow the host.
    const updateResult = await db
      .update(sessionTable)
      .set({ activeOrganizationId: targetProject.organizationId, activeProjectId: projectId })
      .where(and(
        eq(sessionTable.token, sessionData.session.token),
        eq(sessionTable.userId, currentUser.id),
        expectedSession.activeOrganizationId === null ? isNull(sessionTable.activeOrganizationId)
          : eq(sessionTable.activeOrganizationId, expectedSession.activeOrganizationId),
        expectedSession.activeProjectId === null ? isNull(sessionTable.activeProjectId)
          : eq(sessionTable.activeProjectId, expectedSession.activeProjectId),
      ))
      .returning({ activeProjectId: sessionTable.activeProjectId });

    // RETURNING confirms this write. A later read could observe another tab's
    // successful selection and incorrectly report that our update failed.
    if (updateResult.length === 0) {
      return { success: false, message: "Project selection changed. Refresh and try again." };
    }

    const projectContext: ProjectContext = {
      id: targetProject.id,
      name: targetProject.name,
      slug: targetProject.slug || undefined,
      organizationId: targetProject.organizationId,
      isDefault: targetProject.isDefault,
      userRole: targetProject.role || "project_viewer",
    };

    return {
      success: true,
      message: `Switched to ${targetProject.name}`,
      project: projectContext,
    };
  } catch (error) {
    logger.error({ error: safeErrorFields(error), projectId }, "Failed to switch project");
    return { success: false, message: "Failed to switch project" };
  }
}

/** The session may not use the requested project. auth-context answers 403 by its code, whatever the message says. */
export class ProjectAccessDeniedError extends Error {
  readonly code = "PROJECT_ACCESS_DENIED";
  constructor(message: string) {
    super(message);
    this.name = "ProjectAccessDeniedError";
  }
}

/** The expected-project header refused: the active project is no longer the one the caller started with. */
export const PROJECT_MISMATCH_MESSAGE = "Project changed in another tab";
export class ProjectMismatchError extends Error {
  readonly code = "PROJECT_MISMATCH";
  constructor() {
    super(PROJECT_MISMATCH_MESSAGE);
    this.name = "ProjectMismatchError";
  }
}

/**
 * A client that wrote against a specific project (project setup) sends `x-supercheck-project-id`.
 * When the session's active project differs, another tab switched it, so the write is refused
 * instead of landing in the wrong project. Absent header = no check.
 */
function assertExpectedProject(expectedProjectId: string | null, activeProjectId: string) {
  if (expectedProjectId && expectedProjectId !== activeProjectId) throw new ProjectMismatchError();
}

/**
 * Require project context middleware for API routes
 */
export async function requireProjectContext(): Promise<ProjectAuthContext> {
  // Use cached session to avoid duplicate DB round-trips
  const sessionData = await getCachedAuthSession();
  
  if (!sessionData?.session?.token) {
    throw new Error("Authentication required");
  }

  // Check for project override header
  const headersList = await headers();
  const requestedProjectId = headersList.get("x-project-id");

  // Use optimization unified query (1 DB call instead of 6-10)
  const ctx = await getUnifiedAuthContext(sessionData.session.token, requestedProjectId);

  if (!ctx.isValid) {
     // A requested project the caller cannot use fails exactly like one that does not exist, so the answer never
     // reveals that another organization's project id is real.
     // Only a foreign project is folded into the missing-project answer; session and database failures keep their own.
     if (requestedProjectId && ctx.error === "Not a member of this project's organization") {
       throw new ProjectAccessDeniedError("Access denied: You do not have access to the requested project.");
     }
     throw new Error(ctx.error || "Authentication failed");
  }

  if (!ctx.projectId || !ctx.organizationId) {
     // SECURITY: If an explicit x-project-id was requested but unified auth couldn't resolve it,
     // reject the request rather than falling back to a different project context.
     // This prevents an attacker from requesting a cross-org project and silently getting
     // their own default project context instead.
     if (requestedProjectId) {
       throw new ProjectAccessDeniedError("Access denied: You do not have access to the requested project.");
     }
     
     // Fallback: If unified query didn't find project, try the old (slow) way 
     // which handles default project creation logic
     // This ensures we don't break "first login" flow while optimizing standard flow
     const slowProject = await getCurrentProjectContext();
     if (!slowProject) {
        throw new Error(
          "No active project found. Please ensure you have access to at least one project."
        );
     }
     
     assertExpectedProject(headersList.get(PROJECT_HEADER), slowProject.id);
     const userId = ctx.userId; // unified auth handles impersonation
     
     return {
        userId,
        project: slowProject,
        organizationId: slowProject.organizationId,
        // Rare first-login path: one fresh read instead of carrying the flag through the slow lookup.
        orgPendingDeletion: await isOrgPendingDeletion(slowProject.organizationId, { fresh: true }),
     };
  }

  // SECURITY: Resolve effective role with project-assignment awareness.
  // Org-wide roles (org_owner/org_admin) can access all projects in org.
  // Project-limited roles (project_admin/project_editor) require explicit project membership;
  // without membership, degrade to viewer.
  const effectiveRole: string | null = resolveEffectiveProjectRole(
    ctx.organizationRole,
    ctx.projectRole,
  );

  if (!effectiveRole) {
    throw new ProjectAccessDeniedError("Access denied: You do not have a valid role for this project.");
  }
  assertExpectedProject(headersList.get(PROJECT_HEADER), ctx.projectId);

  return {
    userId: ctx.userId,
    organizationId: ctx.organizationId,
    orgPendingDeletion: ctx.organizationPendingDeletion === true,
    project: {
        id: ctx.projectId,
        name: ctx.projectName || "Unknown Project",
        slug: undefined,
        organizationId: ctx.organizationId,
        isDefault: ctx.isDefaultProject || false,
        userRole: effectiveRole, 
    },
  };
}

/** The project this browser session is working in, or null; lets approval screens preselect it. */
export async function getSessionActiveProjectId(sessionToken: string): Promise<string | null> {
  const [row] = await db
    .select({ activeProjectId: sessionTable.activeProjectId })
    .from(sessionTable)
    .where(eq(sessionTable.token, sessionToken))
    .limit(1);
  return row?.activeProjectId ?? null;
}
