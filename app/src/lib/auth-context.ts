import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
/**
 * Unified Authentication Context
 *
 * Provides project-scoped authentication for API routes, supporting both:
 * 1. Bearer token in Authorization header (CLI tokens: sck_live_*, sck_test_*)
 * 2. Session cookie (existing Better Auth flow from browser/dashboard)
 *
 * This is the primary auth middleware for all API routes that need project context.
 * It is a drop-in replacement for requireProjectContext() with added Bearer token support.
 *
 * CLI tokens are project-scoped API keys stored in the `apikey` table.
 * They carry the userId and projectId of the user who created them,
 * inheriting that user's RBAC permissions.
 */

import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { defaultKeyHasher } from "@better-auth/api-key";
import { db } from "@/utils/db";
import { apikey, projects, member, projectMembers, organization, user } from "@/db/schema";
import { eq, and, isNull, or, gt } from "drizzle-orm";
import { hashApiKey, isCliToken } from "@/lib/security/api-key-hash";
import { Role } from "@/lib/rbac/permissions-client";
import { resolveEffectiveProjectRole } from "@/lib/rbac/effective-project-role";
import { requireProjectContext, type ProjectContext } from "@/lib/project-context";
import { requireAuth as requireSessionAuth } from "@/lib/rbac/middleware";
import { isSuperAdmin } from "@/lib/rbac/super-admin";
import { getActiveOrganization } from "@/lib/session";
import { createLogger } from "@/lib/logger/index";

const logger = createLogger({ module: "auth-context" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

export interface AuthContext {
  userId: string;
  project: ProjectContext;
  organizationId: string;
  /** The organization is pending deletion: the permission layer makes it read-only. */
  orgPendingDeletion: boolean;
  /** Organization name (available for CLI token auth) */
  organizationName?: string;
  /** Organization slug (available for CLI token auth) */
  organizationSlug?: string;
  /** Whether this request was authenticated via CLI token (vs session cookie) */
  isCliAuth: boolean;
  /** Id of the CLI token that authenticated this request (set only for CLI auth). */
  cliTokenId?: string;
  /** Expiry of the CLI token that authenticated this request; null when it never expires. */
  cliTokenExpiresAt?: Date | null;
}

/**
 * Custom error class for authentication failures.
 * Allows catch blocks to distinguish auth errors (401) from server errors (500).
 */
export class AuthError extends Error {
  /** 401 when unauthenticated, 403 when authenticated but not permitted. */
  readonly status: 401 | 403;

  constructor(message: string, status: 401 | 403 = 401) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

/** project-context throws this when the expected-project header names a project that is not active. By code, not instanceof, so specs that mock project-context still work. */
function isProjectMismatch(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "PROJECT_MISMATCH";
}

/** HTTP status for an auth failure: 403 for scope denials, otherwise 401. */
/** requireProjectContext throws ProjectAccessDeniedError when the session may not use the requested project. By code, like isProjectMismatch. */
const isProjectAccessDenied = (error: unknown) =>
  error instanceof Error && (error as { code?: unknown }).code === "PROJECT_ACCESS_DENIED";

export function authErrorStatus(error: unknown): 401 | 403 | 409 {
  if (isProjectMismatch(error)) return 409;
  if (isProjectAccessDenied(error)) return 403;
  return error instanceof AuthError ? error.status : 401;
}

/** Standard JSON response for an auth failure, preserving 401 vs 403. */
export function authErrorResponse(error: unknown): NextResponse {
  return NextResponse.json(
    {
      error: error instanceof Error ? error.message : "Authentication required",
      ...(isProjectMismatch(error) ? { code: "PROJECT_MISMATCH" } : {}),
    },
    { status: authErrorStatus(error) },
  );
}

/**
 * Check if an error is an authentication error thrown by requireAuthContext
 * or requireProjectContext. Matches both AuthError instances and known
 * message patterns from the session-based auth flow.
 */
export function isAuthError(error: unknown): boolean {
  if (error instanceof AuthError || isProjectMismatch(error) || isProjectAccessDenied(error)) return true;
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("authentication required") ||
      msg.includes("invalid or expired cli token") ||
      msg.includes("invalid token type") ||
      msg.includes("authentication failed") ||
      msg.includes("no active project found")
    );
  }
  return false;
}

/**
 * Check if an error is a project-configuration error (missing/no project).
 * These should typically return 404 or 422, not 401.
 */
export function isProjectConfigError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return msg.includes("no active project found");
  }
  return false;
}

/**
 * Extract Bearer token from Authorization header.
 * Returns null if no Bearer token is present.
 */
async function getBearerToken(): Promise<string | null> {
  const headersList = await headers();
  const authHeader = headersList.get("authorization");
  if (!authHeader) return null;

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Authenticate a CLI token (sck_live_* or sck_test_*) and return auth context.
 *
 * The token is looked up in the `apikey` table using hash-based verification.
 * The token must:
 * - Be enabled
 * - Not be expired
 * - Have a projectId (CLI tokens are project-scoped)
 *
 * The returned context contains the token owner's userId, their project,
 * and the organization — exactly matching the shape from requireProjectContext().
 */
async function authenticateCliToken(token: string): Promise<AuthContext | null> {
  // The token itself is valid in the cases below that throw: its owner just no longer has access. That is
  // a 403 ("authenticated, not permitted"), so clients stop telling the user to log in again.
  // Verify by exact hash lookup instead of the display-only `start` column.
  // This supports old SHA-256 keys and Better Auth api-key hashes while avoiding
  // brittle auth failures when manually inserted keys have a stale display prefix.
  const legacyInputHash = hashApiKey(token);
  const pluginInputHash = await defaultKeyHasher(token);
  const hashConditions = Array.from(
    new Set([legacyInputHash, pluginInputHash])
  ).map((inputHash) => eq(apikey.key, inputHash));

  const candidateKeys = await db
    .select({
      id: apikey.id,
      key: apikey.key,
      userId: apikey.referenceId,
      projectId: apikey.projectId,
      enabled: apikey.enabled,
      expiresAt: apikey.expiresAt,
      permissions: apikey.permissions,
      banned: user.banned,
      banExpires: user.banExpires,
    })
    .from(apikey)
    .innerJoin(user, eq(user.id, apikey.referenceId))
    .where(
      and(
        eq(apikey.enabled, true),
        isNull(apikey.jobId),
        hashConditions.length === 1 ? hashConditions[0] : or(...hashConditions),
        // Exclude expired tokens at DB level to avoid unnecessary hash comparisons
        or(isNull(apikey.expiresAt), gt(apikey.expiresAt, new Date()))
      )
    )
    .limit(1);

  const matchedKey = candidateKeys[0] ?? null;
  if (!isCredentialOwnerActive(matchedKey)) {
    logger.warn(
      { keyPrefix: token.substring(0, 12) },
      "Invalid CLI token attempted"
    );
    return null;
  }

  // Legacy keys may predate capability markers; explicit scopes must allow CLI access.
  if (matchedKey.permissions != null) {
    try {
      const permissions: unknown = typeof matchedKey.permissions === "string"
        ? JSON.parse(matchedKey.permissions) : matchedKey.permissions;
      if (!Array.isArray(permissions) || !permissions.includes("cli:full")) return null;
    } catch {
      return null;
    }
  }

  // CLI tokens must be project-scoped
  if (!matchedKey.projectId) {
    logger.warn(
      { keyId: matchedKey.id },
      "CLI token has no project scope"
    );
    return null;
  }

  // Fetch project + organization + user role in one query
  const contextResult = await db
    .select({
      projectId: projects.id,
      projectName: projects.name,
      projectSlug: projects.slug,
      projectIsDefault: projects.isDefault,
      projectOrgId: projects.organizationId,
      orgName: organization.name,
      orgSlug: organization.slug,
      orgPendingAt: organization.deletionRequestedAt,
      projectRole: projectMembers.role,
      orgRole: member.role,
    })
    .from(projects)
    .innerJoin(
      organization,
      eq(organization.id, projects.organizationId)
    )
    .leftJoin(
      projectMembers,
      and(
        eq(projectMembers.projectId, projects.id),
        eq(projectMembers.userId, matchedKey.userId)
      )
    )
    .leftJoin(
      member,
      and(
        eq(member.organizationId, projects.organizationId),
        eq(member.userId, matchedKey.userId)
      )
    )
    .where(and(eq(projects.id, matchedKey.projectId), eq(projects.status, "active")))
    .limit(1);

  const ctx = contextResult[0];
  if (!ctx) {
    logger.warn(
      { keyId: matchedKey.id, projectId: matchedKey.projectId },
      "CLI token references non-existent project"
    );
    return null;
  }

  const isTokenOwnerSuperAdmin = await isSuperAdmin(matchedKey.userId);

  // SECURITY: If user has been removed from both org and project, reject the token
  // unless the token owner is a super admin. This matches session auth behavior.
  if (!ctx.orgRole && !ctx.projectRole && !isTokenOwnerSuperAdmin) {
    logger.warn(
      { keyId: matchedKey.id, userId: matchedKey.userId, projectId: matchedKey.projectId },
      "CLI token owner has no org or project membership — access denied"
    );
    throw new AuthError("The token's owner no longer has access to this project", 403);
  }

  // Roles are single-valued, as in session auth: a legacy comma-joined role grants nothing.
  const effectiveRole = isTokenOwnerSuperAdmin
    ? Role.SUPER_ADMIN
    : ctx.orgRole?.includes(",")
      ? null
      : resolveEffectiveProjectRole(ctx.orgRole, ctx.projectRole);

  if (!effectiveRole) {
    logger.warn(
      { keyId: matchedKey.id, userId: matchedKey.userId, projectId: matchedKey.projectId, orgRole: ctx.orgRole, projectRole: ctx.projectRole },
      "CLI token owner has no valid role for project — access denied"
    );
    throw new AuthError("The token's owner no longer has a role in this project", 403);
  }

  // Update last request timestamp (best-effort, non-blocking for auth flow)
  try {
    await db.update(apikey)
      .set({ lastRequest: new Date() })
      .where(eq(apikey.id, matchedKey.id))
      .execute();
  } catch (err) {
    // Log but don't fail auth — this is a non-critical telemetry update
    logger.error({ err }, "Failed to update API key last request");
  }

  return {
    userId: matchedKey.userId,
    organizationId: ctx.projectOrgId,
    orgPendingDeletion: !!ctx.orgPendingAt,
    organizationName: ctx.orgName ?? undefined,
    organizationSlug: ctx.orgSlug ?? undefined,
    isCliAuth: true,
    cliTokenId: matchedKey.id,
    cliTokenExpiresAt: matchedKey.expiresAt,
    project: {
      id: ctx.projectId,
      name: ctx.projectName ?? "Unknown Project",
      slug: ctx.projectSlug ?? undefined,
      organizationId: ctx.projectOrgId,
      isDefault: ctx.projectIsDefault ?? false,
      userRole: effectiveRole,
    },
  };
}

/**
 * Unified authentication for API routes.
 *
 * Accepts both CLI Bearer tokens and session cookies.
 * Returns the same AuthContext shape regardless of auth method.
 *
 * Usage (drop-in replacement for requireProjectContext):
 * ```typescript
 * const context = await requireAuthContext();
 * // context.userId, context.project, context.organizationId — same as before
 * // context.isCliAuth — true if authenticated via CLI token
 * ```
 */
export async function requireAuthContext(): Promise<AuthContext> {
  // 1. Check for Bearer token first (CLI auth)
  const bearerToken = await getBearerToken();

  if (bearerToken) {
    // Only process CLI tokens (sck_live_*, sck_test_*)
    // Trigger tokens (sck_trigger_*) should NOT be used for general API access
    if (!isCliToken(bearerToken)) {
      throw new AuthError(
        "Invalid token type. Use a CLI token (sck_live_* or sck_test_*) for API access. " +
        "Trigger tokens (sck_trigger_*) can only be used for job triggers."
      );
    }

    const cliContext = await authenticateCliToken(bearerToken);
    if (!cliContext) {
      throw new AuthError("Invalid or expired CLI token");
    }

    return cliContext;
  }

  // 2. Fall back to session-based auth (browser/dashboard)
  const sessionContext = await requireProjectContext();
  return {
    ...sessionContext,
    isCliAuth: false,
  };
}

/**
 * User-level authentication context (no project scope required).
 *
 * For org-level and user-level API routes (e.g. /api/organizations, /api/audit)
 * that need Bearer token support but do NOT require project context.
 */
export interface UserAuthContext {
  userId: string;
  projectId: string | null;
  /** Organization ID — from CLI token's project scope, or session's active org */
  organizationId: string | null;
  /** Whether this request was authenticated via CLI token (vs session cookie) */
  isCliAuth: boolean;
}

/**
 * Unified user-level authentication for API routes.
 *
 * Accepts both CLI Bearer tokens and session cookies, returning only userId
 * and organizationId — suitable for org-level routes that don't need project context.
 *
 * CLI path:  Bearer token → authenticateCliToken → extract userId + organizationId
 * Session path:  requireAuth (session) → getActiveOrganization → extract userId + orgId
 *
 * Usage:
 * ```typescript
 * const { userId, organizationId } = await requireUserAuthContext();
 * if (!organizationId) {
 *   return NextResponse.json({ error: 'No active organization found' }, { status: 400 });
 * }
 * ```
 */
export async function requireUserAuthContext(targetProjectId?: string): Promise<UserAuthContext> {
  // 1. Check for Bearer token first (CLI auth)
  const bearerToken = await getBearerToken();

  if (bearerToken) {
    if (!isCliToken(bearerToken)) {
      throw new AuthError(
        "Invalid token type. Use a CLI token (sck_live_* or sck_test_*) for API access. " +
        "Trigger tokens (sck_trigger_*) can only be used for job triggers."
      );
    }

    const cliContext = await authenticateCliToken(bearerToken);
    if (!cliContext) {
      throw new AuthError("Invalid or expired CLI token");
    }

    if (targetProjectId && targetProjectId !== cliContext.project.id) {
      throw new AuthError("CLI token does not authorize this project", 403);
    }

    return {
      userId: cliContext.userId,
      organizationId: cliContext.organizationId,
      projectId: cliContext.project.id,
      isCliAuth: true,
    };
  }

  // 2. Fall back to session-based auth (browser/dashboard)
  const { userId } = await requireSessionAuth();
  const activeOrg = await getActiveOrganization();

  return {
    userId,
    organizationId: activeOrg?.id ?? null,
    projectId: null,
    isCliAuth: false,
  };
}
