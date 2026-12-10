import { NextResponse } from "next/server";
import { db } from "@/utils/db";
import { apikey } from "@/db/schema";
import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { deleteKeyKeepingChildren, lockProjectForKeyIssuance } from "@/lib/auth/cli-key-service";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { createLogger } from "@/lib/logger/pino-config";

const logger = createLogger({ module: "cli-tokens" });

/**
 * DELETE /api/cli-tokens/current — Revoke the CLI token used for this request.
 *
 * A token may always revoke itself, whatever its owner's role, so no `apiKey`
 * permission is required. The id comes from the authenticated key, never from
 * the request, so this endpoint can only ever revoke the caller's own token.
 * Tokens and trigger keys created with it are left in place (unlike an admin revoke).
 */
export async function DELETE() {
  try {
    const context = await requireAuthContext();
    if (!context.isCliAuth || !context.cliTokenId) {
      return NextResponse.json(
        { error: "This endpoint requires CLI token authentication" },
        { status: 401 }
      );
    }

    const tokenId = context.cliTokenId;
    // Only this token goes. Keys it minted (CI keys, trigger keys) keep working under their own permissions
    // and project; the cascade belongs to an admin revoke or disable (a possible compromise), not to logout.
    // Same project lock as every other tree change, so concurrent revokes of nested tokens cannot deadlock.
    const kept = await db.transaction(async (tx) => {
      await lockProjectForKeyIssuance(tx, context.project.id);
      const keptIds = await deleteKeyKeepingChildren(tx, tokenId, {
        projectId: context.project.id,
        organizationId: context.organizationId,
      });
      const keptRows = keptIds.length
        ? await tx.select({ jobId: apikey.jobId }).from(apikey).where(and(
            inArray(apikey.id, keptIds),
            eq(apikey.enabled, true),
            or(isNull(apikey.expiresAt), gt(apikey.expiresAt, new Date())),
          )) // only keys that still work count as left active
        : [];
      return { ids: keptIds, triggerKeys: keptRows.filter((r) => r.jobId).length, tokens: keptRows.filter((r) => !r.jobId).length };
    });

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "cli_token_revoked",
      resource: "api_key",
      resourceId: tokenId,
      metadata: { projectId: context.project.id, self: true, keptChildren: kept.ids },
      success: true,
    });

    logger.info({ tokenId, projectId: context.project.id }, "CLI token revoked itself");

    return NextResponse.json({
      success: true,
      message: "CLI token revoked successfully",
      // Keys this token created stay active; the CLI tells the user where to revoke them.
      kept: { tokens: kept.tokens, triggerKeys: kept.triggerKeys },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error }, "Error revoking the current CLI token");
    return NextResponse.json(
      { error: "Failed to revoke CLI token" },
      { status: 500 }
    );
  }
}
