import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { apikey, user } from "@/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import { z } from "zod";
import { logAuditEvent } from "@/lib/audit-logger";
import { capExpiryToCliToken } from "@/lib/auth/cli-token-expiry";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext, isImpersonatedSession } from "@/lib/rbac/middleware";
import {
  issueCliApiKeyAtomically,
  MAX_CLI_TOKENS_PER_PROJECT,
} from "@/lib/auth/cli-key-service";
import { createLogger } from "@/lib/logger/pino-config";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

const MAX_BODY_BYTES = 16 * 1024;
const logger = createLogger({ module: "cli-tokens" });

const createCliTokenSchema = z.object({
  name: z
    .string()
    .min(1, "Name is required")
    .max(100, "Name must be at most 100 characters")
    .transform((val) => val.trim())
    .refine((val) => val.length > 0, "Name cannot be empty after trimming"),
  expiresIn: z
    .number()
    .min(3600, "Expiry must be at least 1 hour")
    .max(365 * 24 * 60 * 60, "Expiry cannot exceed 1 year")
    .optional(),
});

/**
 * GET /api/cli-tokens — List CLI tokens for the current project
 *
 * Returns all CLI tokens (sck_live_*, sck_test_*) scoped to the current project.
 * Job-scoped trigger keys are excluded (they have a non-null jobId).
 */
export async function GET() {
  try {
    const context = await requireAuthContext();

    const canView = checkPermissionWithContext("apiKey", "view", context);
    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions" },
        { status: 403 }
      );
    }

    const tokens = await db
      .select({
        id: apikey.id,
        name: apikey.name,
        start: apikey.start,
        enabled: apikey.enabled,
        ownerId: apikey.referenceId,
        createdAt: apikey.createdAt,
        expiresAt: apikey.expiresAt,
        lastRequest: apikey.lastRequest,
        createdByName: user.name,
        createdByImage: user.image,
      })
      .from(apikey)
      .leftJoin(user, eq(apikey.referenceId, user.id))
      .where(
        and(
          eq(apikey.projectId, context.project.id),
          isNull(apikey.jobId) // CLI tokens have no jobId
        )
      )
      .orderBy(apikey.createdAt);

    return NextResponse.json({
      success: true,
      tokens: tokens.map((t) => ({
        id: t.id,
        name: t.name || "Unnamed Token",
        enabled: Boolean(t.enabled),
        isOwner: t.ownerId === context.userId,
        createdAt: t.createdAt?.toISOString() || new Date().toISOString(),
        expiresAt: t.expiresAt?.toISOString() || null,
        start: t.start || "sck_...",
        lastRequest: t.lastRequest?.toISOString() || null,
        createdByName: t.createdByName || null,
        createdByImage: t.createdByImage ?? null,
      })),
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error }, "Error fetching CLI tokens");
    return NextResponse.json(
      { error: "Failed to fetch CLI tokens" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/cli-tokens — Create a new CLI token for the current project
 *
 * Generates a project-scoped CLI token (sck_live_*).
 * The plain token is returned once and never stored — only the hash is persisted.
 */
export async function POST(request: NextRequest) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;

    const canCreate = checkPermissionWithContext("apiKey", "create", context);
    if (!canCreate) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions");
    }

    // A token minted while impersonating would belong to the impersonated user and outlive the impersonation.
    if (!context.isCliAuth && (await isImpersonatedSession())) {
      return NextResponse.json(
        { error: "CLI tokens cannot be created while impersonating a user" },
        { status: 403 }
      );
    }

    let requestBody;
    const read = await readJsonBody(request, MAX_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    requestBody = read.body;

    const validation = createCliTokenSchema.safeParse(requestBody);
    if (!validation.success) {
      return NextResponse.json(
        {
          error: "Validation failed",
          details: validation.error.issues.map((err) => ({
            field: err.path.join(".") || "unknown",
            message: err.message || "Invalid value",
          })),
        },
        { status: 400 }
      );
    }

    const { name } = validation.data;
    const expiresIn = capExpiryToCliToken(context, validation.data.expiresIn);
    if (expiresIn === null) {
      return NextResponse.json({ error: "The CLI token has expired" }, { status: 401 });
    }

    const issued = await issueCliApiKeyAtomically({
      userId: context.userId,
      organizationId: context.organizationId,
      projectId: context.project.id,
      name,
      expiresInSeconds: expiresIn,
      notAfter: context.isCliAuth ? context.cliTokenExpiresAt : null,
      // Revoked with the minting token, so deleting a leaked token also removes what it minted.
      parentKeyId: context.isCliAuth ? context.cliTokenId : null,
    });

    if (!issued.ok && issued.reason === "access_ended") {
      return NextResponse.json({ error: "You no longer have access to this project" }, { status: 403 });
    }
    if (!issued.ok && issued.reason === "parent_expired") {
      return NextResponse.json({ error: "The CLI token has expired" }, { status: 401 });
    }
    if (!issued.ok) {
      return issued.reason === "limit_reached"
        ? NextResponse.json(
            { error: `Maximum of ${MAX_CLI_TOKENS_PER_PROJECT} CLI tokens per project reached` },
            { status: 400 }
          )
        : NextResponse.json(
            { error: "A CLI token with this name already exists" },
            { status: 409 }
          );
    }

    const { key: newToken } = issued;
    const tokenValue = newToken.plaintext;
    const expiresAt = newToken.expiresAt;
    const now = newToken.createdAt;

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "cli_token_created",
      resource: "api_key",
      resourceId: newToken.id,
      metadata: {
        tokenName: name,
        projectId: context.project.id,
        expiresAt: expiresAt?.toISOString(),
      },
      success: true,
    });

    logger.info(
      { projectId: context.project.id, tokenId: newToken.id },
      "CLI token created"
    );

    return NextResponse.json(
      {
        success: true,
        token: {
          id: newToken.id,
          name: newToken.name,
          // SECURITY: Plain token returned once only — not stored
          key: tokenValue,
          start: newToken.start,
          enabled: true,
          expiresAt: expiresAt?.toISOString() || null,
          createdAt: now.toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error }, "Error creating CLI token");
    return NextResponse.json(
      { error: "Failed to create CLI token" },
      { status: 500 }
    );
  }
}
