import { isUuid } from "@/lib/uuid";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { projectVariables } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { resolveProjectPermissionContext, checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { createVariableSchema, createFileVariableSchema, MAX_FILE_SIZE, resolveFileMimeType, variableValidationDetails, type VariableType } from "@/lib/validations/variable";
import { logAuditEvent } from "@/lib/audit-logger";
import { encryptValue } from "@/lib/encryption";
import { getS3Client } from "@/lib/s3-proxy";
import { PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { loadCreators } from "@/lib/creators";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

const FILE_VARIABLES_BUCKET = process.env.S3_PROJECT_DATA_FILES_BUCKET_NAME || "project-data-files";

// Drizzle wraps the driver error, so the Postgres code can sit on `cause`.
const isUniqueViolation = (e: unknown): boolean =>
  [e, (e as { cause?: unknown } | null)?.cause].some(
    (x) => !!x && typeof x === "object" && (x as { code?: unknown }).code === "23505"
  );

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { userId } = await requireUserAuthContext((await params).id);
    const resolvedParams = await params;
    const projectId = resolvedParams.id;

    // Resolve permission context (2-3 DB queries total, reused for all checks)
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const permCtx = await resolveProjectPermissionContext(userId, projectId);
    if (!permCtx) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    // All permission checks are O(1) sync operations
    const canView = checkPermissionWithContext("variable", "view", permCtx);
    const canCreate = checkPermissionWithContext("variable", "create", permCtx);
    const canDelete = checkPermissionWithContext("variable", "delete", permCtx);
    const canViewSecrets = checkPermissionWithContext("variable", "view_secrets", permCtx);

    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions to view variables" },
        { status: 403 }
      );
    }

    // Fetch variables
    // Using ID ordering instead of createdAt since UUIDv7 is time-ordered (PostgreSQL 18+)
    const variables = await db
      .select()
      .from(projectVariables)
      .where(eq(projectVariables.projectId, projectId))
      .orderBy(projectVariables.id);

    const creatorOf = await loadCreators(variables.map((variable) => variable.createdByUserId));

    // Process variables - never send secret values in list API
    const processedVariables = variables.map((variable) => {
      if (variable.isSecret) {
        return {
          ...variable,
          ...creatorOf(variable.createdByUserId),
          value: undefined,
          encryptedValue: undefined,
          storagePath: undefined,
        };
      } else {
        return {
          ...variable,
          ...creatorOf(variable.createdByUserId),
          encryptedValue: undefined,
          storagePath: undefined,
        };
      }
    });

    return NextResponse.json({
      success: true,
      data: processedVariables,
      // New names
      canCreate,
      canDelete,
      canViewSecrets,
      // Backward compatibility with old names
      canCreateEdit: canCreate,
      canManage: canDelete,
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    console.error("Error fetching project variables:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const resolvedParams = await params;
    const projectId = resolvedParams.id;

    const { userId, isCliAuth } = await requireUserAuthContext((await params).id);
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;

    // Resolve permission context (2-3 DB queries, replaces separate project + permission lookups)
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const permCtx = await resolveProjectPermissionContext(userId, projectId);
    if (!permCtx) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    if (!checkPermissionWithContext("variable", "create", permCtx)) {
      return await permissionDeniedResponse(permCtx.organizationId, "Insufficient permissions to create variables");
    }

    const contentType = request.headers.get("content-type") || "";
    const isMultipart = contentType.includes("multipart/form-data");

    try {
      if (isMultipart) {
        // File-type variable creation via FormData
        return await handleFileVariableCreate(request, projectId, userId, permCtx.organizationId);
      }

      // Standard variable/secret creation via JSON
      const read = await readJsonBody(request);
      if (read instanceof NextResponse) return read;
      const body = read.body;

      // Reject file-type variables sent as JSON — they must use multipart/form-data
      if (body && body.type === "file") {
        return NextResponse.json(
          { error: "File variables must be created using multipart/form-data upload" },
          { status: 400 }
        );
      }

      const validatedData = createVariableSchema.parse(body);
      const effectiveType: VariableType = validatedData.isSecret ? "secret" : "variable";

      // Check if variable key already exists for this project
      const existingVariable = await db
        .select()
        .from(projectVariables)
        .where(
          and(
            eq(projectVariables.projectId, projectId),
            eq(projectVariables.key, validatedData.key)
          )
        )
        .limit(1);

      if (existingVariable.length > 0) {
        return NextResponse.json(
          { error: "Variable with this name already exists" },
          { status: 400 }
        );
      }

      // Prepare variable data
      const variableData: Record<string, unknown> = {
        projectId,
        key: validatedData.key,
        isSecret: effectiveType === "secret",
        type: effectiveType,
        description: validatedData.description?.trim() || null,
        createdByUserId: userId,
        value: "",
        encryptedValue: null as string | null,
      };

      if (effectiveType === "secret") {
        // Encrypt the value and store in encryptedValue field
        const encrypted = encryptValue(validatedData.value, projectId);
        variableData.encryptedValue = encrypted;
        variableData.value = "[ENCRYPTED]"; // Placeholder
      } else {
        variableData.value = validatedData.value;
        variableData.encryptedValue = null;
      }

      // Insert the variable
      const [newVariable] = await db
        .insert(projectVariables)
        .values(variableData as typeof projectVariables.$inferInsert)
        .returning();

      await logAuditEvent({
        userId,
        organizationId: permCtx.organizationId,
        action: "variable_created",
        resource: "project_variable",
        resourceId: newVariable.id,
        metadata: { projectId, key: newVariable.key, isSecret: newVariable.isSecret },
        success: true,
      });

      // Return the variable (without encrypted data)
      const responseVariable = {
        ...newVariable,
        encryptedValue: undefined,
        storagePath: undefined,
        value: effectiveType === "secret" ? "[ENCRYPTED]" : newVariable.value,
      };

      return NextResponse.json({
        success: true,
        data: responseVariable,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return NextResponse.json(
          {
            error: error.issues[0]?.message ?? "Invalid input. Please check the variable name, value, and type.",
            details: variableValidationDetails(error),
          },
          { status: 400 }
        );
      }

      // Handle unique constraint violation (concurrent create race condition)
      if (isUniqueViolation(error)) {
        return NextResponse.json(
          { error: "Variable with this name already exists" },
          { status: 400 }
        );
      }

      console.error("Error creating project variable:", error);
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

    console.error("Error creating project variable:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

/** Handle file-type variable creation from multipart/form-data */
async function handleFileVariableCreate(
  request: NextRequest,
  projectId: string,
  userId: string,
  organizationId?: string,
) {
  // Reject obviously oversized requests before buffering the body
  const contentLength = parseInt(request.headers.get("content-length") || "0", 10);
  if (contentLength > MAX_FILE_SIZE + 1_048_576) {
    return NextResponse.json(
      { error: "Request body too large" },
      { status: 413 }
    );
  }

  const formData = await request.formData().catch(() => null);
  if (!formData) return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
  const key = formData.get("key") as string;
  const description = (formData.get("description") as string) || undefined;
  const file = formData.get("file") as File | null;

  if (!file) {
    return NextResponse.json(
      { error: "File is required for file-type variables" },
      { status: 400 }
    );
  }

  // Resolve MIME type from browser-provided type or file extension
  const resolvedMimeType = resolveFileMimeType(file);
  if (!resolvedMimeType) {
    return NextResponse.json(
      { error: "Unable to determine file type. Supported extensions: .csv, .json, .txt, .tsv, .xml, .yaml, .yml" },
      { status: 400 }
    );
  }

  // Validate metadata
  const validated = createFileVariableSchema.safeParse({
    key,
    description,
    type: "file",
    fileName: file.name,
    fileSize: file.size,
    mimeType: resolvedMimeType,
  });

  if (!validated.success) {
    return NextResponse.json(
      {
        error: validated.error.issues[0]?.message ?? "Invalid input. Please check the file name, key, and file type.",
        details: variableValidationDetails(validated.error),
      },
      { status: 400 }
    );
  }

  // Check if variable key already exists
  const existingVariable = await db
    .select()
    .from(projectVariables)
    .where(
      and(
        eq(projectVariables.projectId, projectId),
        eq(projectVariables.key, validated.data.key)
      )
    )
    .limit(1);

  if (existingVariable.length > 0) {
    return NextResponse.json(
      { error: "Variable with this name already exists" },
      { status: 400 }
    );
  }

  // Upload file to S3
  const buffer = Buffer.from(await file.arrayBuffer());

  if (buffer.length > MAX_FILE_SIZE) {
    return NextResponse.json(
      { error: `File size exceeds maximum of ${MAX_FILE_SIZE / (1024 * 1024)}MB` },
      { status: 400 }
    );
  }

  const sanitizedFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const uniqueId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const storagePath = `projects/${projectId}/variables/${Date.now()}-${uniqueId}-${sanitizedFileName}`;

  const s3 = getS3Client();
  await s3.send(
    new PutObjectCommand({
      Bucket: FILE_VARIABLES_BUCKET,
      Key: storagePath,
      Body: buffer,
      ContentType: resolvedMimeType,
    })
  );

  // Insert the variable record
  let newVariable;
  try {
    [newVariable] = await db
      .insert(projectVariables)
      .values({
        projectId,
        key: validated.data.key,
        value: "", // No text value for file variables
        isSecret: false,
        type: "file",
        fileName: file.name,
        fileSize: file.size,
        mimeType: resolvedMimeType,
        storagePath,
        description: validated.data.description?.trim() || null,
        createdByUserId: userId,
      })
      .returning();
  } catch (dbError) {
    // Clean up orphaned S3 file if DB insert fails
    try {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: FILE_VARIABLES_BUCKET,
          Key: storagePath,
        })
      );
    } catch (cleanupError) {
      console.error("Failed to clean up S3 file after DB insert failure:", cleanupError);
    }
    throw dbError;
  }

  await logAuditEvent({
    userId,
    organizationId,
    action: "variable_created",
    resource: "project_variable",
    resourceId: newVariable.id,
    metadata: { projectId, key: newVariable.key, isSecret: false },
    success: true,
  });

  return NextResponse.json({
    success: true,
    data: {
      ...newVariable,
      encryptedValue: undefined,
      storagePath: undefined,
    },
  });
}
