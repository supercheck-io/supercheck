import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { duplicateNameError } from "@/lib/name-conflict";
import { NameConflictError, rethrowNameConflict } from "@/lib/name-conflict-error";
import { NextRequest, NextResponse } from "next/server";
import { defaultKeyHasher } from "@better-auth/api-key";
import { z } from "zod";
import { db } from "@/utils/db";
import { tests, projects, apikey, user } from "@/db/schema";
import { and, eq, or } from "drizzle-orm";
import { logAuditEvent } from "@/lib/audit-logger";
import { subscriptionService } from "@/lib/services/subscription-service";
import { resolveProjectPermissionContext, checkPermissionWithContext } from "@/lib/rbac/middleware";
import { hashApiKey } from "@/lib/security/api-key-hash";
import { createLogger } from "@/lib/logger/pino-config";
import { validateTestScript } from "@/lib/script-type-validator";
import { decodeStoredTestScript, encodeStoredTestScript } from "@/lib/test-script";
import { MAX_SCRIPT_BODY_BYTES, MAX_SCRIPT_LENGTH } from "@/lib/validations/common";
import { readJsonBody } from "@/lib/http/read-capped-json";

const logger = createLogger({ module: "recordings" });

function normalizeApiKeyPermissions(rawPermissions: unknown): string[] {
  if (!rawPermissions) {
    return [];
  }

  let parsedPermissions = rawPermissions;

  if (typeof parsedPermissions !== "string") {
    if (Array.isArray(parsedPermissions)) {
      return parsedPermissions.filter(
        (permission): permission is string => typeof permission === "string"
      );
    }

    if (typeof parsedPermissions !== "object") {
      return [];
    }

    return Object.entries(parsedPermissions).flatMap(([resource, actions]) => {
      if (!Array.isArray(actions)) {
        return [];
      }

      return actions
        .filter((action): action is string => typeof action === "string")
        .map((action) => `${resource}:${action}`);
    });
  }

  try {
    return normalizeApiKeyPermissions(JSON.parse(parsedPermissions));
  } catch {
    return [parsedPermissions];
  }
}

const recordingSchema = z.object({
  projectId: z.string().guid("Invalid project ID format"),
  name: z
    .string()
    .min(1, "Name is required")
    .max(255, "Name must be less than 255 characters")
    .transform((val) => val.trim()),
  script: z
    .string()
    .min(1, "Script is required")
    .max(MAX_SCRIPT_LENGTH, `Script cannot exceed ${MAX_SCRIPT_LENGTH} characters`),
  metadata: z.object({
    recordedAt: z.string(),
    duration: z.number().int().nonnegative(),
    stepsCount: z.number().int().nonnegative(),
    baseUrl: z.string().url(),
    browserInfo: z.string().optional(),
    extensionVersion: z.string().optional(),
  }),
})
  // Checked after the name is trimmed.
  .refine(({ name }) => name !== "", { path: ["name"], message: "Name is required" })
  .refine(({ name }) => !name.includes("\0"), { path: ["name"], message: "Name cannot contain NUL characters" });

/**
 * POST /api/recordings
 * Save a recorded script as a new test
 * 
 * Authentication: API Key (X-API-Key header)
 * Used by: Supercheck Recorder Chrome Extension
 */
export async function POST(request: NextRequest) {
  const startTime = Date.now();

  try {
    // ========================================
    // AUTHENTICATION - API Key
    // ========================================
    const apiKeyHeader = request.headers.get("X-API-Key")?.trim();

    if (!apiKeyHeader) {
      return NextResponse.json(
        {
          success: false,
          error: "API key required",
          message: "Provide X-API-Key header",
        },
        { status: 401 }
      );
    }

    const legacyInputHash = hashApiKey(apiKeyHeader);
    const pluginInputHash = await defaultKeyHasher(apiKeyHeader);
    const hashConditions = Array.from(new Set([legacyInputHash, pluginInputHash])).map((keyHash) =>
      eq(apikey.key, keyHash)
    );

    const matchingKeys = await db
      .select({
        id: apikey.id,
        key: apikey.key,
        userId: apikey.referenceId,
        enabled: apikey.enabled,
        expiresAt: apikey.expiresAt,
        permissions: apikey.permissions,
        prefix: apikey.prefix,
        banned: user.banned,
        banExpires: user.banExpires,
      })
      .from(apikey)
      .innerJoin(user, eq(user.id, apikey.referenceId))
      .where(
        and(
          eq(apikey.enabled, true),
          hashConditions.length === 1 ? hashConditions[0] : or(...hashConditions)
        )
      )
      .limit(1);

    const matchedKey = matchingKeys[0] ?? null;

    if (!isCredentialOwnerActive(matchedKey)) {
      logger.warn(
        { keyPrefix: apiKeyHeader.substring(0, 8) },
        "Invalid API key attempt"
      );
      return NextResponse.json(
        { success: false, error: "Invalid API key" },
        { status: 401 }
      );
    }

    if (matchedKey.expiresAt && new Date() > matchedKey.expiresAt) {
      return NextResponse.json(
        { success: false, error: "API key expired" },
        { status: 401 }
      );
    }

    const normalizedPermissions = normalizeApiKeyPermissions(matchedKey.permissions);
    const hasRecorderPermission = Array.isArray(normalizedPermissions)
      && normalizedPermissions.includes("recorder:save");
    const isExtensionKey = matchedKey.prefix === "ext";

    if (!hasRecorderPermission && !isExtensionKey) {
      logger.warn(
        { keyId: matchedKey.id, prefix: matchedKey.prefix },
        "Non-recorder API key attempted to access recordings endpoint"
      );
      return NextResponse.json(
        {
          success: false,
          error: "API key is not authorized for recorder uploads",
        },
        { status: 403 }
      );
    }

    const userId = matchedKey.userId;

    // ========================================
    // REQUEST VALIDATION
    // ========================================
    const read = await readJsonBody(request, MAX_SCRIPT_BODY_BYTES, { nul: "keep" });
    if (read instanceof NextResponse) return read;
    const body = read.body;

    const validation = recordingSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        {
          success: false,
          error: "Validation failed",
          details: validation.error.issues.map((err) => ({
            field: err.path.join(".") || "unknown",
            message: err.message,
          })),
        },
        { status: 400 }
      );
    }

    const data = validation.data;

    // ========================================
    // PROJECT AUTHORIZATION
    // ========================================
    const project = await db
      .select({
        id: projects.id,
        name: projects.name,
        organizationId: projects.organizationId,
      })
      .from(projects)
      .where(and(eq(projects.id, data.projectId), eq(projects.status, "active")))
      .limit(1);

    if (project.length === 0) {
      return NextResponse.json(
        { success: false, error: "Project not found" },
        { status: 404 }
      );
    }

    const permissionContext = await resolveProjectPermissionContext(userId, data.projectId);
    const canCreate = permissionContext
      && checkPermissionWithContext("test", "create", permissionContext);

    if (!canCreate) {
      return NextResponse.json(
        { success: false, error: "Insufficient permissions" },
        { status: 403 }
      );
    }

    const decodedScript = decodeStoredTestScript(data.script);
    const typeValidation = decodedScript.trim()
      ? validateTestScript(decodedScript, "browser")
      : { valid: false, error: "Script is empty" };
    if (!typeValidation.valid) {
      return NextResponse.json(
        { success: false, error: typeValidation.error },
        { status: 400 }
      );
    }

    // ========================================
    // SUBSCRIPTION VALIDATION
    // ========================================
    if (project[0].organizationId) {
      try {
        await subscriptionService.blockUntilSubscribed(
          project[0].organizationId
        );
        await subscriptionService.requireValidPolarCustomer(
          project[0].organizationId
        );
      } catch (error) {
        logger.warn(
          { orgId: project[0].organizationId },
          "Subscription validation failed"
        );
        return NextResponse.json(
          {
            success: false,
            error:
              error instanceof Error
                ? error.message
                : "Subscription required",
          },
          { status: 402 }
        );
      }
    }

    const nameError = await duplicateNameError("test", data.projectId, data.name);
    if (nameError) {
      return NextResponse.json({ success: false, error: nameError }, { status: 409 });
    }

    // ========================================
    // CREATE TEST
    // ========================================
    const [newTest] = await db
      .insert(tests)
      .values({
        projectId: data.projectId,
        organizationId: project[0].organizationId,
        createdByUserId: userId,
        title: data.name,
        description: `Recorded with Supercheck Recorder on ${new Date(
          data.metadata.recordedAt
        ).toLocaleString()}\n\nBase URL: ${data.metadata.baseUrl}\nSteps: ${data.metadata.stepsCount}\nDuration: ${Math.round(data.metadata.duration / 1000)}s`,
        type: "browser",
        script: encodeStoredTestScript(data.script),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: tests.id })
      .catch(rethrowNameConflict("test", data.name));

    const testId = newTest.id;

    // ========================================
    // AUDIT LOG
    // ========================================
    await logAuditEvent({
      userId,
      organizationId: project[0].organizationId || undefined,
      action: "test_created",
      resource: "test",
      resourceId: testId,
      metadata: {
        source: "recorder_extension",
        projectId: data.projectId,
        projectName: project[0].name,
        testName: data.name,
        extensionVersion: data.metadata.extensionVersion,
        recordingDuration: data.metadata.duration,
        stepsCount: data.metadata.stepsCount,
      },
      success: true,
    });

    const duration = Date.now() - startTime;
    logger.info({ testId, projectId: data.projectId, duration }, "Recording saved");

    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;

    return NextResponse.json(
      {
        success: true,
        data: {
          testId,
          redirectUrl: `${baseUrl}/tests/${testId}`,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof NameConflictError) {
      return NextResponse.json({ success: false, error: error.message }, { status: 409 });
    }
    logger.error({ err: error }, "Failed to save recording");

    return NextResponse.json(
      { success: false, error: "Failed to save recording" },
      { status: 500 }
    );
  }
}
