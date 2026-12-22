import { liveJob } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { apikey, jobs } from "@/db/schema";
import { and, eq, ne, sql } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { logAuditEvent } from "@/lib/audit-logger";
import { z } from "zod";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
const updateKeySchema = z.object({
  enabled: z.boolean().optional(),
  name: z.string().trim().min(1).max(100).optional(),
}).refine((v) => v.enabled !== undefined || v.name !== undefined, "No fields to update");

// PATCH /api/jobs/[id]/api-keys/[keyId] - Update API key settings
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; keyId: string }> }
) {
  try {
    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;
    const { id: jobId, keyId } = await params;

    const canUpdate = checkPermissionWithContext("apiKey", "update", authCtx);
    if (!canUpdate) {
      return await permissionDeniedResponse(authCtx.organizationId, "Insufficient permissions");
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const parsed = updateKeySchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const { enabled, name } = parsed.data;

    if (!isUuid((await params).id) || !isUuid((await params).keyId)) return NextResponse.json({ error: "API key not found" }, { status: 404 });
    const keyRecord = await db
      .select({
        id: apikey.id,
        jobId: apikey.jobId,
        ownerId: apikey.referenceId,
        enabled: apikey.enabled,
        organizationId: jobs.organizationId,
        projectId: jobs.projectId,
      })
      .from(apikey)
      .leftJoin(jobs, eq(jobs.id, apikey.jobId))
      .where(
        and(
          eq(apikey.id, keyId),
          eq(apikey.jobId, jobId),
          eq(jobs.projectId, authCtx.project.id),
          eq(jobs.organizationId, authCtx.organizationId),
          liveJob()
        )
      )
      .limit(1);

    if (!keyRecord.length) {
      return NextResponse.json({ error: "API key not found" }, { status: 404 });
    }

    // Re-enabling undoes a revocation: only the key's owner or a holder of apiKey:delete may do it.
    const restrictedReenable =
      enabled === true &&
      keyRecord[0].ownerId !== authCtx.userId &&
      !checkPermissionWithContext("apiKey", "delete", authCtx);
    if (restrictedReenable && keyRecord[0].enabled === false) {
      return NextResponse.json({ error: "Only the key's owner or an admin can re-enable it" }, { status: 403 });
    }

    // Update the API key directly in database
    const updateData: Partial<typeof apikey.$inferInsert> = {};
    if (enabled !== undefined) updateData.enabled = enabled;
    if (name !== undefined) updateData.name = name;
    updateData.updatedAt = new Date();

    // A rename takes the same per-job lock as key creation, so it cannot race a same-named create.
    // The URL id may differ in case; create locks on the stored id, so rename must too.
    const canonicalJobId = keyRecord[0].jobId ?? jobId;
    const updatedKey = await db.transaction(async (tx) => {
      if (name !== undefined) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${canonicalJobId}, 0))`);
        const [clash] = await tx
          .select({ id: apikey.id })
          .from(apikey)
          .where(and(eq(apikey.jobId, canonicalJobId), eq(apikey.name, name), ne(apikey.id, keyId)))
          .limit(1);
        if (clash) return null;
      }
      return tx
        .update(apikey)
        .set(updateData)
        // A restricted caller must not overwrite a revocation that landed after the pre-read.
        .where(restrictedReenable ? and(eq(apikey.id, keyId), eq(apikey.enabled, true)) : eq(apikey.id, keyId))
        // Never return the stored key hash or owner id.
        .returning({
          id: apikey.id,
          name: apikey.name,
          enabled: apikey.enabled,
          expiresAt: apikey.expiresAt,
          jobId: apikey.jobId,
        });
    });
    if (!updatedKey) {
      return NextResponse.json({ error: "An API key with this name already exists for this job" }, { status: 409 });
    }
    if (!updatedKey.length) {
      return NextResponse.json({ error: "API key state changed" }, { status: 409 });
    }

    await logAuditEvent({
      userId: authCtx.userId,
      organizationId: authCtx.organizationId,
      action: "api_key_updated",
      resource: "api_key",
      resourceId: keyId,
      metadata: { apiKeyName: updatedKey[0].name, enabled, name, jobId: canonicalJobId, projectId: authCtx.project.id },
      success: true,
    });

    return NextResponse.json({
      success: true,
      apiKey: updatedKey[0],
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error updating API key:", error);
    return NextResponse.json(
      { error: "Failed to update API key" },
      { status: 500 }
    );
  }
}

// DELETE /api/jobs/[id]/api-keys/[keyId] - Delete API key
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; keyId: string }> }
) {
  try {
    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;
    const { id: jobId, keyId } = await params;

    const canDelete = checkPermissionWithContext("apiKey", "delete", authCtx);
    if (!canDelete) {
      return await permissionDeniedResponse(authCtx.organizationId, "Insufficient permissions");
    }

    if (!isUuid((await params).id) || !isUuid((await params).keyId)) return NextResponse.json({ error: "API key not found" }, { status: 404 });
    const keyRecord = await db
      .select({
        id: apikey.id,
        name: apikey.name,
        jobId: apikey.jobId,
        organizationId: jobs.organizationId,
        projectId: jobs.projectId,
      })
      .from(apikey)
      .leftJoin(jobs, eq(jobs.id, apikey.jobId))
      .where(
        and(
          eq(apikey.id, keyId),
          eq(apikey.jobId, jobId),
          eq(jobs.projectId, authCtx.project.id),
          eq(jobs.organizationId, authCtx.organizationId),
          liveJob()
        )
      )
      .limit(1);

    if (!keyRecord.length) {
      return NextResponse.json({ error: "API key not found" }, { status: 404 });
    }

    // Delete the API key directly from database
    const deleted = await db
      .delete(apikey)
      .where(and(eq(apikey.id, keyId), eq(apikey.jobId, jobId)))
      .returning({ id: apikey.id });

    // Two concurrent deletes both pass the read above; only the one that removed the key records it.
    if (deleted.length > 0) {
      await logAuditEvent({
        userId: authCtx.userId,
        organizationId: authCtx.organizationId,
        action: "api_key_deleted",
        resource: "api_key",
        resourceId: keyId,
        metadata: { apiKeyName: keyRecord[0].name, jobId: keyRecord[0].jobId, projectId: authCtx.project.id },
        success: true,
      });
    }

    return NextResponse.json({
      success: true,
      message: "API key deleted successfully",
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error deleting API key:", error);
    return NextResponse.json(
      { error: "Failed to delete API key" },
      { status: 500 }
    );
  }
} 
