import { NextResponse } from "next/server";
import { db } from "@/utils/db";
import { apikey } from "@/db/schema";
import { inArray } from "drizzle-orm";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { lockKeyTree, lockProjectForKeyIssuance } from "@/lib/auth/cli-key-service";
import { createLogger } from "@/lib/logger/pino-config";

const logger = createLogger({ module: "cli-tokens" });

/**
 * DELETE /api/cli-tokens/current — Revoke the CLI token used for this request.
 *
 * A token may always revoke itself, whatever its owner's role, so no `apiKey`
 * permission is required. The id comes from the authenticated key, never from
 * the request, so this endpoint can only ever revoke the caller's own token.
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
    const cascaded = await db.transaction(async (tx) => {
      await lockProjectForKeyIssuance(tx, context.project.id);
      const children = await lockKeyTree(tx, tokenId);
      await tx.delete(apikey).where(inArray(apikey.id, [tokenId, ...children]));
      return children;
    });
    for (const childId of cascaded) {
      await logAuditEvent({
        userId: context.userId,
        organizationId: context.organizationId,
        action: "cli_token_revoked",
        resource: "api_key",
        resourceId: childId,
        metadata: { projectId: context.project.id, cascadedFrom: tokenId },
        success: true,
      });
    }

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "cli_token_revoked",
      resource: "api_key",
      resourceId: tokenId,
      metadata: { projectId: context.project.id, self: true },
      success: true,
    });

    logger.info({ tokenId, projectId: context.project.id }, "CLI token revoked itself");

    return NextResponse.json({
      success: true,
      message: "CLI token revoked successfully",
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
