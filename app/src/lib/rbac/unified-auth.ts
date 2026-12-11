import { db } from "@/utils/db";
import { safeErrorFields } from "@/lib/log-safe-error";
import { session, user, member, projects, projectMembers, organization } from "@/db/schema";
import { eq, and, asc, gt } from "drizzle-orm";
import { normalizeRole } from "./role-normalizer";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { Role } from "./permissions-client";
import { hasSuperAdminPower } from "./super-admin-power";

type UnifiedAuthContext = {
  // Session / User
  userId: string;
  userEmail?: string | null;
  impersonatedBy: string | null;
  // Project
  projectId: string | null;
  projectName: string | null;
  projectRole: string | null;
  isDefaultProject: boolean | null;
  // Organization
  organizationId: string | null;
  organizationSlug: string | null;
  organizationRole: string | null;
  subscriptionStatus: string | null;
  polarCustomerId: string | null;
  /** The organization is pending deletion (read from the organization row this query already joins). */
  organizationPendingDeletion?: boolean;
  // Valid?
  isValid: boolean;
  error?: string;
};

/**
 * optimized one-shot query to get all auth context
 * Replaces: getSession -> getCurrentProjectContext -> getUserRole -> etc
 */
export async function getUnifiedAuthContext(
  token: string, 
  requestedProjectId?: string | null
): Promise<UnifiedAuthContext> {
  if (!token) {
    return {
      isValid: false,
      userId: "",
      impersonatedBy: null,
      projectId: null,
      projectName: null,
      projectRole: null,
      isDefaultProject: null,
      organizationId: null,
      organizationSlug: null,
      organizationRole: null,
      subscriptionStatus: null,
      polarCustomerId: null,
      error: "No token provided",
    };
  }

  try {
    // 1. Fetch Session + Basic User Info
    const sessionResult = await db
      .select({
        userId: session.userId,
        activeProjectId: session.activeProjectId,
        activeOrgId: session.activeOrganizationId,
        impersonatedBy: session.impersonatedBy,
        email: user.email,
        role: user.role,
        twoFactorEnabled: user.twoFactorEnabled,
        banned: user.banned,
        banExpires: user.banExpires,
      })
      .from(session)
      .leftJoin(user, eq(session.userId, user.id))
      .where(and(eq(session.token, token), gt(session.expiresAt, new Date())))
      .limit(1);

    const s = sessionResult[0];

    if (!s) {
      return {
        isValid: false,
        userId: "",
        impersonatedBy: null,
        projectId: null,
        projectName: null,
        projectRole: null,
        isDefaultProject: null,
        organizationId: null,
        organizationSlug: null,
        organizationRole: null,
        subscriptionStatus: null,
        polarCustomerId: null,
        error: "Invalid session",
      };
    }

    // Same rule as every other credential: an expired temporary ban no longer blocks access.
    const sessionUserId = s.userId;
    if (!isCredentialOwnerActive(s)) {
        return {
          isValid: false,
          userId: sessionUserId,
          impersonatedBy: null,
          projectId: null,
          projectName: null,
          projectRole: null,
          isDefaultProject: null,
          organizationId: null,
          organizationSlug: null,
          organizationRole: null,
          subscriptionStatus: null,
          polarCustomerId: null,
          error: "User is banned",
        };
    }
    
    // Determine effective Project ID (requested > session > none)
    // Note: We don't default to "default project" here yet, that logic remains in project-context for now
    // to avoid complex conditional SQL. We just resolve what we know.
    const targetProjectId = requestedProjectId || s.activeProjectId;
    
    // 2. Parallel Fetch: Project Details & Roles
    // We can do this in one query using LEFT JOINs
    
    if (targetProjectId) {
       const contextResult = await db
         .select({
            // Project
            projectId: projects.id,
            projectName: projects.name,
            projectIsDefault: projects.isDefault,
            projectOrgId: projects.organizationId,
            // Project Member Role
            projectRole: projectMembers.role,
            // Organization Member Role
            orgRole: member.role,
            // Org Details
            orgSlug: organization.slug,
            subStatus: organization.subscriptionStatus,
            polarId: organization.polarCustomerId,
            orgPendingAt: organization.deletionRequestedAt
         })
         .from(projects)
         .leftJoin(organization, eq(projects.organizationId, organization.id))
         .leftJoin(
            projectMembers, 
            and(
                eq(projectMembers.projectId, projects.id),
                eq(projectMembers.userId, s.userId)
            )
         )
         .leftJoin(
            member,
            and(
                eq(member.organizationId, projects.organizationId),
                eq(member.userId, s.userId)
            )
         )
         .where(and(
           eq(projects.id, targetProjectId),
           eq(projects.status, "active"),
           // Explicit project overrides retain their membership-checked scope.
           !requestedProjectId && s.activeOrgId ? eq(projects.organizationId, s.activeOrgId) : undefined,
         ))
         .limit(1);

       const candidate = contextResult[0];
       // Membership roles are single-valued in app RBAC. Do not turn a legacy
       // comma-joined role into viewer access and bypass owner exclusion.
       if (candidate?.orgRole?.includes(",")) {
         throw new Error("Unsupported organization membership role");
       }
       let ctx: typeof candidate | undefined = candidate;
       if (!requestedProjectId && candidate?.orgRole === "org_owner") {
         const [assignedOrganization] = await db.select({ id: organization.id }).from(organization)
           .innerJoin(member, eq(member.organizationId, organization.id))
           .where(and(eq(member.userId, s.userId), eq(member.role, "org_owner")))
           .orderBy(asc(organization.createdAt), asc(organization.id)).limit(1);
         if (candidate.projectOrgId !== assignedOrganization?.id) ctx = undefined;
       }
       
       if (ctx) {
           // SECURITY: Verify user has organization membership for the project's org.
           // Without this check, a user could pass an x-project-id header for a project
           // in a different organization and get a valid context with null roles,
           // enabling cross-tenant context confusion.
           // Super admins bypass organization membership and retain their
           // system-level role in project-scoped permission contexts.
           const isSA = hasSuperAdminPower(s.role, s.twoFactorEnabled);
           if (!ctx.orgRole) {
             if (!isSA) {
               return {
                 isValid: false,
                 userId: s.userId,
                 impersonatedBy: null,
                 projectId: null,
                 projectName: null,
                 projectRole: null,
                 isDefaultProject: null,
                 organizationId: null,
                 organizationSlug: null,
                 organizationRole: null,
                 subscriptionStatus: null,
                 polarCustomerId: null,
                 error: "Not a member of this project's organization",
               };
             }
           }

           return {
               isValid: true,
               userId: s.userId,
               userEmail: s.email,
               impersonatedBy: s.impersonatedBy,
               
               projectId: ctx.projectId,
               projectName: ctx.projectName,
               isDefaultProject: ctx.projectIsDefault,
               projectRole: isSA
                 ? Role.SUPER_ADMIN
                 : ctx.projectRole
                   ? normalizeRole(ctx.projectRole)
                   : null,
               
               organizationId: ctx.projectOrgId,
               organizationSlug: ctx.orgSlug,
               organizationRole: isSA
                 ? Role.SUPER_ADMIN
                 : ctx.orgRole
                   ? normalizeRole(ctx.orgRole)
                   : null,
               
               subscriptionStatus: ctx.subStatus,
               polarCustomerId: ctx.polarId,
               organizationPendingDeletion: !!ctx.orgPendingAt
           };
       }
    }
    
    // Fallback if no project context or project not found
    return {
        isValid: true,
        userId: s.userId,
        userEmail: s.email,
        impersonatedBy: s.impersonatedBy,
        projectId: null,
        projectName: null,
        projectRole: null,
        isDefaultProject: null,
        organizationId: null, // No project resolved, so tenant membership is unverified.
        organizationSlug: null, // Would need another query, but rare case for API routes requiring project
        organizationRole: null,
        subscriptionStatus: null,
        polarCustomerId: null,
    };

  } catch (error) {
    console.error("Unified Auth Error:", safeErrorFields(error));
    return {
        isValid: false,
        userId: "",
        impersonatedBy: null,
        projectId: null,
        projectName: null,
        projectRole: null,
        isDefaultProject: null,
        organizationId: null,
        organizationSlug: null,
        organizationRole: null,
        subscriptionStatus: null,
        polarCustomerId: null,
        error: "Internal auth error"
    };
  }
}
