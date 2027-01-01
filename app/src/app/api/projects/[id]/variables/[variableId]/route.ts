import { isUuid } from "@/lib/uuid";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { projectVariables } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { resolveProjectPermissionContext, checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { updateVariableSchema, keySchema, MAX_FILE_SIZE, ALLOWED_FILE_MIME_TYPES, readVariableForm, resolveFileMimeType, variableValidationDetails, type VariableType } from "@/lib/validations/variable";
import { logAuditEvent } from "@/lib/audit-logger";
import { encryptValue } from "@/lib/encryption";
import { getS3Client } from "@/lib/s3-proxy";
import { PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { secretInUseMessage, breaksSecretRefs } from "@/lib/monitor-secret-usage";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

const FILE_VARIABLES_BUCKET = process.env.S3_PROJECT_DATA_FILES_BUCKET_NAME || "project-data-files";

// Drizzle wraps driver errors; the Postgres code lives on `cause`.
const isUniqueViolation = (e: unknown): boolean =>
  [e, (e as { cause?: unknown } | null)?.cause].some(
    (x) => !!x && typeof x === "object" && (x as { code?: unknown }).code === "23505"
  );

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; variableId: string }> }
) {
  try {
    const resolvedParams = await params;
    const projectId = resolvedParams.id;
    const variableId = resolvedParams.variableId;

    const { userId } = await requireUserAuthContext((await params).id);

    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const permCtx = await resolveProjectPermissionContext(userId, projectId);
    if (!permCtx) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    if (!checkPermissionWithContext("variable", "view", permCtx)) {
      return NextResponse.json(
        { error: "Insufficient permissions to view variables" },
        { status: 403 }
      );
    }

    // Get the variable
    if (!isUuid((await params).variableId)) return NextResponse.json({ error: "Variable not found" }, { status: 404 });
    const [variable] = await db
      .select()
      .from(projectVariables)
      .where(
        and(
          eq(projectVariables.id, variableId),
          eq(projectVariables.projectId, projectId)
        )
      );

    if (!variable) {
      return NextResponse.json(
        { error: "Variable not found" },
        { status: 404 }
      );
    }

    // Return masked value for secrets. Use dedicated decrypt endpoint for explicit reveal.
    if (variable.isSecret) {
      return NextResponse.json({
        success: true,
        data: {
          id: variable.id,
          projectId: variable.projectId,
          key: variable.key,
          value: "[ENCRYPTED]",
          isSecret: variable.isSecret,
          type: variable.type,
          description: variable.description,
          fileName: variable.fileName,
          fileSize: variable.fileSize,
          mimeType: variable.mimeType,
          createdByUserId: variable.createdByUserId,
          createdAt: variable.createdAt,
          updatedAt: variable.updatedAt,
        },
      });
    } else {
      // Regular variable, return as is
      return NextResponse.json({
        success: true,
        data: {
          id: variable.id,
          projectId: variable.projectId,
          key: variable.key,
          value: variable.value,
          isSecret: variable.isSecret,
          type: variable.type,
          description: variable.description,
          fileName: variable.fileName,
          fileSize: variable.fileSize,
          mimeType: variable.mimeType,
          createdByUserId: variable.createdByUserId,
          createdAt: variable.createdAt,
          updatedAt: variable.updatedAt,
        },
      });
    }
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    console.error("Error fetching variable:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; variableId: string }> }
) {
  try {
    const resolvedParams = await params;
    const projectId = resolvedParams.id;
    const variableId = resolvedParams.variableId;

    const { userId, isCliAuth } = await requireUserAuthContext((await params).id);
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;

    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const permCtx = await resolveProjectPermissionContext(userId, projectId);
    if (!permCtx) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    if (!checkPermissionWithContext("variable", "update", permCtx)) {
      return await permissionDeniedResponse(permCtx.organizationId, "Insufficient permissions to update variables");
    }

    try {

      // Check if variable exists and belongs to the project
      if (!isUuid((await params).variableId)) return NextResponse.json({ error: "Variable not found" }, { status: 404 });
      const [existingVariable] = await db
        .select()
        .from(projectVariables)
        .where(
          and(
            eq(projectVariables.id, variableId),
            eq(projectVariables.projectId, projectId)
          )
        );

      if (!existingVariable) {
        return NextResponse.json(
          { error: "Variable not found" },
          { status: 404 }
        );
      }

      // Handle file-type variable update via multipart/form-data
      const contentType = request.headers.get("content-type") || "";
      if (contentType.includes("multipart/form-data")) {
        return await handleFileVariableUpdate(request, existingVariable, projectId, variableId, userId, permCtx.organizationId);
      }

      const read = await readJsonBody(request);
      if (read instanceof NextResponse) return read;
      const body = read.body;

      const validatedData = updateVariableSchema.parse(body);

      // Read and write under one row lock. Two edits at once would otherwise both decide from the same old row, and a new
      // value could be stored as plain text in a variable that the other edit just made secret.
      const updatedVariable = await db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(projectVariables)
          .where(
            and(
              eq(projectVariables.id, variableId),
              eq(projectVariables.projectId, projectId)
            )
          )
          .for("update");
        if (!existing) return null; // Deleted since it was read above.

        const breaking = breaksSecretRefs(existing, validatedData);
        if (breaking) {
          const inUse = await secretInUseMessage(projectId, existing.key, breaking, tx);
          if (inUse) return NextResponse.json({ error: inUse }, { status: 409 });
        }

        // If key is being changed, check for conflicts
        if (validatedData.key && validatedData.key !== existing.key) {
          const conflictingVariable = await tx
            .select()
            .from(projectVariables)
            .where(
              and(
                eq(projectVariables.projectId, projectId),
                eq(projectVariables.key, validatedData.key)
              )
            )
            .limit(1);

          if (conflictingVariable.length > 0) {
            return NextResponse.json(
              { error: "Variable with this name already exists" },
              { status: 400 }
            );
          }
        }

        const effectiveIsSecret = validatedData.isSecret ?? existing.isSecret;

        // File-type variables require multipart/form-data upload
        if (existing.type === "file") {
          return NextResponse.json(
            { error: "File-type variables must be updated using multipart/form-data" },
            { status: 400 }
          );
        }

        // Prepare update data
        const updateData: Record<string, string | boolean | Date | null> = {
          updatedAt: new Date(),
        };

        if (validatedData.key !== undefined) {
          updateData.key = validatedData.key;
        }

        if (validatedData.description !== undefined) {
          const normalizedDescription = validatedData.description.trim();
          updateData.description = normalizedDescription === "" ? null : normalizedDescription;
        }

        if (validatedData.isSecret !== undefined) {
          updateData.isSecret = validatedData.isSecret;
          // Keep type column in sync with isSecret flag (matches CLI endpoint behavior)
          updateData.type = validatedData.isSecret ? "secret" : "variable";
        }

        // Handle value transition/update rules
        if (validatedData.value !== undefined) {
          if (effectiveIsSecret) {
            updateData.encryptedValue = encryptValue(validatedData.value, projectId);
            updateData.value = "[ENCRYPTED]";
          } else {
            updateData.value = validatedData.value;
            updateData.encryptedValue = null;
          }
        } else if (
          validatedData.isSecret !== undefined &&
          validatedData.isSecret !== existing.isSecret
        ) {
          if (validatedData.isSecret) {
            if (!existing.value || existing.value === "[ENCRYPTED]") {
              return NextResponse.json(
                {
                  error:
                    "Cannot mark as secret without providing a value. The existing plaintext is unavailable.",
                },
                { status: 400 }
              );
            }

            updateData.encryptedValue = encryptValue(existing.value, projectId);
            updateData.value = "[ENCRYPTED]";
          } else {
            return NextResponse.json(
              { error: "Provide a replacement value to convert a secret to plaintext. Use the audited decrypt action to reveal an existing secret." },
              { status: 400 },
            );
          }
        }

        const [row] = await tx
        .update(projectVariables)
        .set(updateData)
        .where(
          and(
            eq(projectVariables.id, variableId),
            eq(projectVariables.projectId, projectId)
          )
        )
        .returning();

        await logAuditEvent({
        userId,
        organizationId: permCtx.organizationId,
        action: "variable_updated",
        resource: "project_variable",
        resourceId: variableId,
        metadata: {
          projectId,
          key: row.key,
          isSecret: row.isSecret,
          ...(existing.key !== row.key ? { previousKey: existing.key } : {}),
          ...(existing.isSecret !== row.isSecret ? { previousIsSecret: existing.isSecret } : {}),
        },
        success: true,
      }, tx, { strict: true });
        return row;
      });
      if (!updatedVariable) return NextResponse.json({ error: "Variable not found" }, { status: 404 });
      if (updatedVariable instanceof NextResponse) return updatedVariable;

      // Return the variable without encrypted data
      const responseVariable = {
        ...updatedVariable,
        encryptedValue: undefined,
        storagePath: undefined,
        value: updatedVariable.isSecret ? "[ENCRYPTED]" : updatedVariable.value,
      };

      return NextResponse.json({
        success: true,
        data: responseVariable,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return NextResponse.json(
          { error: "Variable with this name already exists" },
          { status: 400 }
        );
      }
      if (error instanceof z.ZodError) {
        return NextResponse.json(
          {
            error: error.issues[0]?.message ?? "Invalid input. Check variable fields and try again.",
            details: variableValidationDetails(error),
          },
          { status: 400 }
        );
      }

      console.error("Error updating project variable:", error);
      return NextResponse.json(
        { error: "Internal server error" },
        { status: 500 }
      );
    }
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    console.error("Error updating project variable:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; variableId: string }> }
) {
  try {
    const resolvedParams = await params;
    const projectId = resolvedParams.id;
    const variableId = resolvedParams.variableId;

    const { userId, isCliAuth } = await requireUserAuthContext((await params).id);
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;

    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const permCtx = await resolveProjectPermissionContext(userId, projectId);
    if (!permCtx) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    if (!checkPermissionWithContext("variable", "delete", permCtx)) {
      return await permissionDeniedResponse(permCtx.organizationId, "Insufficient permissions to delete variables");
    }

    // Check if variable exists and belongs to the project
    if (!isUuid((await params).variableId)) return NextResponse.json({ error: "Variable not found" }, { status: 404 });
    const [existingVariable] = await db
      .select()
      .from(projectVariables)
      .where(
        and(
          eq(projectVariables.id, variableId),
          eq(projectVariables.projectId, projectId)
        )
      );

    if (!existingVariable) {
      return NextResponse.json(
        { error: "Variable not found" },
        { status: 404 }
      );
    }

    if (existingVariable.isSecret || existingVariable.type === "secret") {
      const inUse = await secretInUseMessage(projectId, existingVariable.key, "delete");
      if (inUse) return NextResponse.json({ error: inUse }, { status: 409 });
    }

    // Delete the database row first so the variable is no longer visible.
    // If DB deletion fails, the S3 object is still intact — no corruption.
    const didDelete = await db.transaction(async (tx) => {
      const deleted = await tx
      .delete(projectVariables)
      .where(
        and(
          eq(projectVariables.id, variableId),
          eq(projectVariables.projectId, projectId)
        )
      ).returning({ id: projectVariables.id });
      if (deleted.length === 0) return false;
      await logAuditEvent({
      userId,
      organizationId: permCtx.organizationId,
      action: "variable_deleted",
      resource: "project_variable",
      resourceId: variableId,
      metadata: { projectId, key: existingVariable.key, isSecret: existingVariable.isSecret },
      success: true,
    }, tx, { strict: true });
      return true;
    });
    if (!didDelete) {
      return NextResponse.json({ error: "Variable not found" }, { status: 404 });
    }

    // Best-effort S3 cleanup after the row is gone.
    // An orphaned object is harmless; a row pointing at a deleted object is not.
    if (existingVariable.type === "file" && existingVariable.storagePath) {
      try {
        const s3 = getS3Client();
        await s3.send(
          new DeleteObjectCommand({
            Bucket: FILE_VARIABLES_BUCKET,
            Key: existingVariable.storagePath,
          })
        );
      } catch (s3Error) {
        console.error("Failed to delete file from S3:", s3Error);
        // Orphaned S3 object is acceptable — row is already deleted
      }
    }

    return NextResponse.json({
      success: true,
      message: "Variable deleted successfully",
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    console.error("Error deleting project variable:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

/** Handle file-type variable update from multipart/form-data */
async function handleFileVariableUpdate(
  request: NextRequest,
  existingVariable: typeof projectVariables.$inferSelect,
  projectId: string,
  variableId: string,
  userId: string,
  organizationId?: string,
) {
  if (existingVariable.type !== "file") {
    return NextResponse.json(
      { error: "Only file-type variables can be updated with file upload" },
      { status: 400 }
    );
  }

  // Reject obviously oversized requests before buffering the body
  const contentLength = parseInt(request.headers.get("content-length") || "0", 10);
  if (contentLength > MAX_FILE_SIZE + 1_048_576) {
    return NextResponse.json(
      { error: "Request body too large" },
      { status: 413 }
    );
  }

  const form = await readVariableForm(request);
  if (!form) return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
  const { key, description, file } = form;

  const updateData: Record<string, unknown> = {
    updatedAt: new Date(),
  };

  // Validate description length before any side-effects (S3 upload)
  if (description !== null) {
    const normalizedDescription = description.trim();
    if (normalizedDescription.length > 300) {
      return NextResponse.json(
        { error: "Description must be at most 300 characters" },
        { status: 400 }
      );
    }
    updateData.description = normalizedDescription === "" ? null : normalizedDescription;
  }

  // Validate filename length before S3 upload
  if (file && file.name.length > 255) {
    return NextResponse.json(
      { error: "File name must be at most 255 characters" },
      { status: 400 }
    );
  }

  // Persist key changes for file variables (same as text/secret variables)
  if (key !== null && key !== existingVariable.key) {
    // Validate key format using shared schema
    const keyResult = keySchema.safeParse(key);
    if (!keyResult.success) {
      return NextResponse.json(
        { error: keyResult.error.issues[0]?.message || "Invalid variable name" },
        { status: 400 }
      );
    }
    // Check uniqueness within project
    const existingWithKey = await db
      .select({ id: projectVariables.id })
      .from(projectVariables)
      .where(
        and(
          eq(projectVariables.projectId, projectId),
          eq(projectVariables.key, key)
        )
      )
      .limit(1);
    if (existingWithKey.length > 0) {
      return NextResponse.json(
        { error: "Variable with this name already exists" },
        { status: 400 }
      );
    }
    updateData.key = key;
  }

  if (file) {
    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: `File size exceeds maximum of ${MAX_FILE_SIZE / (1024 * 1024)}MB` },
        { status: 400 }
      );
    }

    const effectiveMimeType = resolveFileMimeType(file);
    if (!effectiveMimeType) {
      return NextResponse.json(
        { error: "Unable to determine file type. Supported extensions: .csv, .json, .txt, .tsv, .xml, .yaml, .yml" },
        { status: 400 }
      );
    }
    if (!(ALLOWED_FILE_MIME_TYPES as readonly string[]).includes(effectiveMimeType)) {
      return NextResponse.json(
        { error: `File type '${effectiveMimeType}' not allowed. Supported types: ${ALLOWED_FILE_MIME_TYPES.join(", ")}` },
        { status: 400 }
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const s3 = getS3Client();

    // Upload new file first (safe: old file still intact if this fails)
    const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const uniqueId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const storagePath = `projects/${projectId}/variables/${Date.now()}-${uniqueId}-${sanitizedFileName}`;

    await s3.send(
      new PutObjectCommand({
        Bucket: FILE_VARIABLES_BUCKET,
        Key: storagePath,
        Body: buffer,
        ContentType: effectiveMimeType,
      })
    );

    updateData.fileName = file.name;
    updateData.fileSize = file.size;
    updateData.mimeType = effectiveMimeType;
    updateData.storagePath = storagePath;
    updateData._oldStoragePath = existingVariable.storagePath;
  }

  const oldStoragePath = updateData._oldStoragePath as string | undefined;
  delete updateData._oldStoragePath;

  let updatedVariable;
  let updateError: unknown;
  try {
    [updatedVariable] = await db
      .update(projectVariables)
      .set(updateData)
      .where(
        and(
          eq(projectVariables.id, variableId),
          eq(projectVariables.projectId, projectId)
        )
      )
      .returning();
  } catch (dbError) {
    updateError = dbError;
  }
  if (!updatedVariable) {
    // The update failed, or the variable was deleted since it was read: remove the file uploaded above.
    if (updateData.storagePath && typeof updateData.storagePath === 'string') {
      try {
        const s3 = getS3Client();
        await s3.send(
          new DeleteObjectCommand({
            Bucket: FILE_VARIABLES_BUCKET,
            Key: updateData.storagePath,
          })
        );
      } catch (cleanupError) {
        console.error("Failed to clean up S3 file after DB update failure:", cleanupError);
      }
    }
    if (updateError) throw updateError;
    return NextResponse.json({ error: "Variable not found" }, { status: 404 });
  }

  await logAuditEvent({
    userId,
    organizationId,
    action: "variable_updated",
    resource: "project_variable",
    resourceId: variableId,
    metadata: {
      projectId,
      key: updatedVariable.key,
      isSecret: false,
      ...(existingVariable.key !== updatedVariable.key ? { previousKey: existingVariable.key } : {}),
    },
    success: true,
  });

  // Delete old file from S3 after successful DB update (best-effort)
  if (oldStoragePath) {
    try {
      const s3 = getS3Client();
      await s3.send(
        new DeleteObjectCommand({
          Bucket: FILE_VARIABLES_BUCKET,
          Key: oldStoragePath,
        })
      );
    } catch (s3Error) {
      console.error("Failed to delete old file from S3 (orphaned):", s3Error);
    }
  }

  return NextResponse.json({
    success: true,
    data: {
      ...updatedVariable,
      encryptedValue: undefined,
      storagePath: undefined,
    },
  });
}
