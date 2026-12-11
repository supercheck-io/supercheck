import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { apikey } from "@/db/schema";
import { eq, and, inArray, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { MAX_CLI_TOKENS_PER_PROJECT, countUsableCliKeys, descendantKeyIds, lockKeyTree, lockParentKeyShared, lockProjectForKeyIssuance } from "@/lib/auth/cli-key-service";
import { createLogger } from "@/lib/logger/pino-config";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

const MAX_BODY_BYTES = 16 * 1024;
const logger = createLogger({ module: "cli-tokens" });

const updateCliTokenSchema = z.object({
  enabled: z.boolean().optional(),
  name: z
    .string()
    .min(1, "Name cannot be empty")
    .max(100, "Name must be less than 100 characters")
    .transform((val) => val.trim())
    .refine((val) => val.length > 0, "Name cannot be empty after trimming")
    .optional(),
});

/**
 * PATCH /api/cli-tokens/[id] — Enable/disable a CLI token
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // UUIDs are stored lower-case; token lineage compares text, so use that form for every comparison.
    const tokenId = (await params).id.toLowerCase();
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;

    const canUpdate = checkPermissionWithContext("apiKey", "update", context);
    if (!canUpdate) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions");
    }

    let body;
    const read = await readJsonBody(request, MAX_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    body = read.body;

    const validation = updateCliTokenSchema.safeParse(body);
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

    const { enabled, name } = validation.data;

    // Require at least one field to update
    if (enabled === undefined && name === undefined) {
      return NextResponse.json(
        { error: "No update fields provided. Specify 'enabled' or 'name'." },
        { status: 400 }
      );
    }

    // Verify the token belongs to this project and is a CLI token (no jobId)
    if (!isUuid((await params).id)) return NextResponse.json({ error: "CLI token not found" }, { status: 404 });
    const tokenRecord = await db
      .select({ id: apikey.id, projectId: apikey.projectId, jobId: apikey.jobId, ownerId: apikey.referenceId, enabled: apikey.enabled, name: apikey.name })
      .from(apikey)
      .where(
        and(
          eq(apikey.id, tokenId),
          eq(apikey.projectId, context.project.id),
          isNull(apikey.jobId)
        )
      )
      .limit(1);

    if (tokenRecord.length === 0) {
      return NextResponse.json({ error: "CLI token not found" }, { status: 404 });
    }
    // Anyone with apiKey:update may revoke a project token, but only its owner may re-enable it,
    // so a stolen token cannot undo another member's revocation.
    if (enabled === true && tokenRecord[0].enabled !== true && tokenRecord[0].ownerId !== context.userId) {
      return NextResponse.json({ error: "Only the token's owner can re-enable it" }, { status: 403 });
    }

    // A CLI token may only re-enable tokens it minted (revoked with it anyway), so a leaked token cannot revive
    // the owner's other disabled tokens. Re-enabling anything else needs the dashboard.
    if (
      enabled === true && tokenRecord[0].enabled !== true && context.isCliAuth &&
      !(context.cliTokenId && (await descendantKeyIds(db, context.cliTokenId)).includes(tokenId))
    ) {
      return NextResponse.json(
        { error: "A CLI token can only re-enable tokens it created. Re-enable this token from the dashboard." },
        { status: 403 }
      );
    }

    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (enabled !== undefined) updateData.enabled = enabled;
    if (name !== undefined) updateData.name = name;

    const cascaded: string[] = [];
    // Re-enabling must respect the same per-project cap as issuance (serialised by the same lock).
    const updated = await db.transaction(async (tx) => {
      if (enabled === true || name !== undefined) await lockProjectForKeyIssuance(tx, context.project.id);
      // Re-read under the lock: the pre-read may be stale (state and name can both have changed).
      // Row-locked so a concurrent revocation cannot be overwritten; ownership is re-checked on the locked row.
      let lockedName: string | null = null;
      if (enabled === true || name !== undefined) {
        const [current] = await tx.select({ enabled: apikey.enabled, ownerId: apikey.referenceId, name: apikey.name }).from(apikey).where(eq(apikey.id, tokenId)).limit(1).for("update");
        if (!current) return "gone" as const;
        lockedName = current.name;
        if (enabled === true) {
          if (current.enabled !== true && current.ownerId !== context.userId) return "forbidden" as const;
          // Repeated on the locked row: the unlocked read above can be stale if the token was disabled meanwhile.
          // The calling token is share-locked and re-checked too: if it was disabled after authentication, it must not
          // revive a child that the same disable just cascaded to.
          if (
            current.enabled !== true && context.isCliAuth &&
            !(context.cliTokenId && (await lockParentKeyShared(tx, context.cliTokenId)) &&
              (await descendantKeyIds(tx, context.cliTokenId)).includes(tokenId))
          ) return "cli_forbidden" as const;
          if (current.enabled === false && (await countUsableCliKeys(tx, context.project.id)) >= MAX_CLI_TOKENS_PER_PROJECT) return null;
        }
      }
      if (name !== undefined && name !== lockedName) {
        // Same uniqueness rule as issuance (cli-key-service), under the same lock.
        const [dup] = await tx.select({ id: apikey.id }).from(apikey).where(and(eq(apikey.projectId, context.project.id), isNull(apikey.jobId), eq(apikey.name, name), ne(apikey.id, tokenId))).limit(1);
        if (dup) return "name_conflict" as const;
      }
      // Disabling a token disables what it minted. The tree is locked first, so a mint in flight cannot leave a live child.
      if (enabled === false) await lockProjectForKeyIssuance(tx, context.project.id);
      const children = enabled === false ? await lockKeyTree(tx, tokenId) : [];
      const [row] = await tx.update(apikey).set(updateData).where(eq(apikey.id, tokenId)).returning();
      if (!row) return "gone" as const; // revoked (e.g. by logout) between the pre-read and now; leave its children alone
      if (children.length) {
        await tx.update(apikey).set({ enabled: false, updatedAt: new Date() }).where(inArray(apikey.id, children));
        cascaded.push(...children);
      }
      return row;
    });
    if (updated === "gone") {
      return NextResponse.json({ error: "CLI token not found" }, { status: 404 });
    }
    if (updated === "cli_forbidden") {
      return NextResponse.json(
        { error: "A CLI token can only re-enable tokens it created. Re-enable this token from the dashboard." },
        { status: 403 }
      );
    }
    if (updated === "forbidden") {
      return NextResponse.json({ error: "Only the token's owner can re-enable it" }, { status: 403 });
    }
    if (updated === "name_conflict") {
      return NextResponse.json({ error: "A CLI token with this name already exists in this project" }, { status: 409 });
    }
    if (!updated) {
      return NextResponse.json(
        { error: `This project already has ${MAX_CLI_TOKENS_PER_PROJECT} active CLI tokens. Revoke one before re-enabling.` },
        { status: 409 }
      );
    }

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "cli_token_updated",
      resource: "api_key",
      resourceId: tokenId,
      metadata: { enabled, name },
      success: true,
    });

    for (const childId of cascaded) {
      await logAuditEvent({
        userId: context.userId,
        organizationId: context.organizationId,
        action: "cli_token_updated",
        resource: "api_key",
        resourceId: childId,
        metadata: { enabled: false, cascadedFrom: tokenId },
        success: true,
      });
    }

    return NextResponse.json({
      success: true,
      token: {
        id: updated.id,
        name: updated.name,
        enabled: updated.enabled,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error }, "Error updating CLI token");
    return NextResponse.json(
      { error: "Failed to update CLI token" },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/cli-tokens/[id] — Revoke (permanently delete) a CLI token
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // UUIDs are stored lower-case; token lineage compares text, so use that form for every comparison.
    const tokenId = (await params).id.toLowerCase();
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;

    const canDelete = checkPermissionWithContext("apiKey", "delete", context);
    if (!canDelete) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions");
    }

    // Verify the token belongs to this project and is a CLI token
    if (!isUuid((await params).id)) return NextResponse.json({ error: "CLI token not found" }, { status: 404 });
    const tokenRecord = await db
      .select({ id: apikey.id, projectId: apikey.projectId, jobId: apikey.jobId })
      .from(apikey)
      .where(
        and(
          eq(apikey.id, tokenId),
          eq(apikey.projectId, context.project.id),
          isNull(apikey.jobId)
        )
      )
      .limit(1);

    if (tokenRecord.length === 0) {
      return NextResponse.json({ error: "CLI token not found" }, { status: 404 });
    }

    // Revoking a token also revokes every token minted with it; the tree is locked so none is added meanwhile.
    const cascaded = await db.transaction(async (tx) => {
      // Same project lock as minting and the other tree locks, so two revokes of nested tokens cannot deadlock.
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
      metadata: { projectId: context.project.id },
      success: true,
    });

    logger.info({ tokenId, projectId: context.project.id }, "CLI token revoked");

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
    logger.error({ err: error }, "Error revoking CLI token");
    return NextResponse.json(
      { error: "Failed to revoke CLI token" },
      { status: 500 }
    );
  }
}
