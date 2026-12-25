import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { duplicateNameError } from "@/lib/name-conflict";
import { NameConflictError, rethrowNameConflict } from "@/lib/name-conflict-error";
import { NextRequest, NextResponse } from "next/server";
import { isInvalidUuidError, isUuid } from "@/lib/uuid";
import { isTestPriority, MAX_SCRIPT_BODY_BYTES, MAX_SCRIPT_LENGTH, MAX_DESCRIPTION_LENGTH } from "@/lib/validations/common";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { db } from "@/utils/db";
import { tests, jobTests, jobs, monitors, TEST_TYPE_VALUES } from "@/db/schema";
import { eq, and, count, sql } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { logAuditEvent } from "@/lib/audit-logger";
import { assertAgentTestSwitchRunnable, thrownStatusResponse } from "@/lib/monitor-write";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import {
  validateTestScript,
  validateScriptTypeMatch,
  normalizeTestType,
  parseTestType,
  isTestTypeOmitted,
  INVALID_TEST_TYPE_MESSAGE,
} from "@/lib/script-type-validator";
import {
  decodeStoredTestScript,
  encodeStoredTestScript,
} from "@/lib/test-script";
import { removeServiceResourceLinks } from "@/lib/resource-deletion/linked-records";
import { requirementIdsOfTests, updateCoverageSnapshot } from "@/lib/requirements-internal";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
// Matches the tests.title varchar(255) column.
const MAX_TITLE_LENGTH = 255;

export async function GET(
  request: NextRequest,
  routeContext: { params: Promise<{ id: string }> },
) {
  const params = await routeContext.params;
  const testId = params.id;
  const includeScript = new URL(request.url).searchParams.get("includeScript");
  const shouldIncludeScript = includeScript !== "false";

  try {
    const context = await requireAuthContext();

    // Check permission to view tests
    const canView = checkPermissionWithContext("test", "view", context);
    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions" },
        { status: 403 },
      );
    }

    // Find the test scoped to current project
    if (!isUuid((await routeContext.params).id)) return NextResponse.json({ error: "Test not found" }, { status: 404 });
    const result = await db
      .select()
      .from(tests)
      .where(
        and(
          eq(tests.id, testId),
          eq(tests.projectId, context.project.id),
          eq(tests.organizationId, context.organizationId),
        ),
      )
      .limit(1);

    if (result.length === 0) {
      return NextResponse.json({ error: "Test not found" }, { status: 404 });
    }

    const test = result[0];

    const decodedScript = shouldIncludeScript
      ? decodeStoredTestScript(test.script || "")
      : undefined;

    // Return the test data
    return NextResponse.json({
      id: test.id,
      title: test.title,
      description: test.description,
      ...(decodedScript !== undefined ? { script: decodedScript } : {}),
      priority: test.priority,
      type: test.type,
      updatedAt: test.updatedAt,
      createdAt: test.createdAt,
    });
  } catch (error) {
    if (isInvalidUuidError(error)) {
      return NextResponse.json({ error: "Test not found" }, { status: 404 });
    }
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : "Authentication required",
        },
        { status: authErrorStatus(error) },
      );
    }
    console.error("Error fetching test:", error);
    return NextResponse.json(
      { error: "Failed to fetch test" },
      { status: 500 },
    );
  }
}

export async function PUT(
  request: NextRequest,
  routeContext: { params: Promise<{ id: string }> },
) {
  const params = await routeContext.params;
  const testId = params.id;

  try {
    const context = await requireAuthContext();

    // Check permissions before looking anything up, so a caller who may not update tests cannot tell a
    // missing test from an existing one (and a malformed id gets the same 403 as a well-formed one).
    const canUpdate = checkPermissionWithContext("test", "update", context);

    if (!canUpdate) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions");
    }

    if (!isUuid(testId)) return NextResponse.json({ error: "Test not found" }, { status: 404 });
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const read = await readJsonBody(request, MAX_SCRIPT_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    if (body.title !== undefined) {
      body.title = typeof body.title === "string" ? body.title.trim() : body.title;
      if (typeof body.title !== "string" || !body.title || [...body.title].length > MAX_TITLE_LENGTH) {
        return NextResponse.json(
          { error: `Title must be 1-${MAX_TITLE_LENGTH} characters` },
          { status: 400 },
        );
      }
    }
    if (
      body.description !== undefined &&
      body.description !== null &&
      (typeof body.description !== "string" ||
        body.description.length > MAX_DESCRIPTION_LENGTH)
    ) {
      return NextResponse.json(
        { error: `Description must be a string up to ${MAX_DESCRIPTION_LENGTH} characters` },
        { status: 400 },
      );
    }

    if (body.priority !== undefined && !isTestPriority(body.priority)) {
      return NextResponse.json(
        { error: "Priority must be one of: low, medium, high" },
        { status: 400 },
      );
    }

    // Find test scoped to current project
    const existingTest = await db.query.tests.findFirst({
      where: and(
        eq(tests.id, testId),
        eq(tests.projectId, context.project.id),
        eq(tests.organizationId, context.organizationId),
      ),
    });

    if (!existingTest) {
      return NextResponse.json({ error: "Test not found" }, { status: 404 });
    }
    if (body.title !== undefined) {
      const nameError = await duplicateNameError("test", context.project.id, body.title, {
        id: existingTest.id,
        name: existingTest.title,
      });
      if (nameError) return NextResponse.json({ error: nameError }, { status: 409 });
    }

    if (
      typeof body.script === "string" &&
      body.script.length > MAX_SCRIPT_LENGTH
    ) {
      return NextResponse.json(
        { error: `Script cannot exceed ${MAX_SCRIPT_LENGTH} characters` },
        { status: 413 },
      );
    }

    if (!isTestTypeOmitted(body.type) && !parseTestType(body.type)) {
      return NextResponse.json({ error: INVALID_TEST_TYPE_MESSAGE }, { status: 400 });
    }
    // Normalize type if provided
    const resolvedType = isTestTypeOmitted(body.type)
      ? existingTest.type
      : normalizeTestType(body.type);
    // A row saved before type values were constrained cannot be updated until it gets an allowed type.
    if (!(TEST_TYPE_VALUES as readonly string[]).includes(resolvedType)) {
      return NextResponse.json(
        { error: `Test type "${resolvedType}" is no longer supported. Choose one of: ${TEST_TYPE_VALUES.join(", ")}.` },
        { status: 400 },
      );
    }

    const hasSubmittedScript = body.script !== undefined;
    if (hasSubmittedScript && typeof body.script !== "string") {
      return NextResponse.json(
        { error: "Script must be a string" },
        { status: 400 },
      );
    }
    if (hasSubmittedScript || resolvedType !== existingTest.type) {
      const decodedScript = decodeStoredTestScript(
        hasSubmittedScript ? body.script : existingTest.script,
      );
      const validation = hasSubmittedScript
        ? validateTestScript(decodedScript, resolvedType)
        : validateScriptTypeMatch(decodedScript, resolvedType);
      if (!validation.valid) {
        return NextResponse.json(
          { error: validation.error, suggestedType: validation.suggestedType },
          { status: 400 },
        );
      }
    }

    // Enabled synthetic monitors on this test start running agent runs once it is an agent test.
    if (resolvedType === "agent" && existingTest.type !== "agent") {
      await assertAgentTestSwitchRunnable(testId, context.organizationId, context.project.id);
    }

    // Update the test
    const [updatedTest] = await db
      .update(tests)
      .set({
        title: body.title !== undefined ? body.title : existingTest.title,
        description:
          body.description !== undefined
            ? body.description
            : existingTest.description,
        script:
          body.script !== undefined
            ? encodeStoredTestScript(body.script)
            : existingTest.script,
        priority:
          body.priority !== undefined ? body.priority : existingTest.priority,
        type: resolvedType,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(tests.id, testId),
          eq(tests.projectId, context.project.id),
          eq(tests.organizationId, context.organizationId),
        ),
      )
      .returning()
      .catch(rethrowNameConflict("test", body.title ?? existingTest.title));
    // Deleted since it was read above.
    if (!updatedTest) return NextResponse.json({ error: "Test not found" }, { status: 404 });

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "test_updated",
      resource: "test",
      resourceId: testId,
      metadata: { testTitle: updatedTest.title, testType: updatedTest.type, testPriority: updatedTest.priority, projectId: context.project.id, projectName: context.project.name },
      success: true,
    });

    return NextResponse.json({ ...updatedTest, script: decodeStoredTestScript(updatedTest.script) });
  } catch (error) {
    if (error instanceof NameConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : "Authentication required",
        },
        { status: authErrorStatus(error) },
      );
    }
    const pending = thrownStatusResponse(error);
    if (pending) return pending;
    console.error(`Error updating test ${testId}:`, error);
    return NextResponse.json(
      { error: "Failed to update test" },
      { status: 500 },
    );
  }
}

export async function PATCH(
  request: NextRequest,
  routeContext: { params: Promise<{ id: string }> },
) {
  // NOTE: This API intentionally deviates from strict REST semantics.
  // PATCH is the canonical endpoint for partial updates and internally reuses
  // the same handler as PUT, which also behaves as a partial update for
  // backward-compatibility with older clients. New consumers should prefer PATCH.
  return PUT(request, routeContext);
}

/**
 * DELETE /api/tests/[id]
 * Deletes a test. Blocks if the test is referenced by jobs or synthetic monitors.
 */
export async function DELETE(
  request: NextRequest,
  routeContext: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await routeContext.params;
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { project, organizationId } = context;

    const canDelete = checkPermissionWithContext("test", "delete", context);
    if (!canDelete) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to delete tests");
    }
    if (!isUuid(id)) return NextResponse.json({ error: "Test not found" }, { status: 404 });

    // Use a transaction to prevent race conditions between usage checks and delete
    const txResult = await db.transaction(async (tx) => {
      // Verify test exists and belongs to current project/org
      const [existingTest] = await tx
        .select({ id: tests.id, title: tests.title, type: tests.type })
        .from(tests)
        .where(
          and(
            eq(tests.id, id),
            eq(tests.projectId, project.id),
            eq(tests.organizationId, organizationId),
          ),
        )
        .limit(1);

      if (!existingTest) {
        return {
          success: false as const,
          status: 404,
          error: "Test not found",
        };
      }

      // Block deletion if test is used in any jobs (scoped to current org/project)
      const [jobUsage] = await tx
        .select({ count: count() })
        .from(jobTests)
        .innerJoin(jobs, eq(jobTests.jobId, jobs.id))
        .where(
          and(
            eq(jobTests.testId, id),
            eq(jobs.projectId, project.id),
            eq(jobs.organizationId, organizationId),
            liveJob(), // a job being deleted no longer uses the test
          ),
        );

      if ((jobUsage?.count ?? 0) > 0) {
        return {
          success: false as const,
          status: 409,
          error: "Cannot delete test",
          details: `This test is used by ${jobUsage.count} job(s). Remove it from all jobs first.`,
        };
      }

      // Block deletion if test is used as a synthetic monitor (scoped to current org/project)
      const [monitorUsage] = await tx
        .select({ count: count() })
        .from(monitors)
        .where(
          and(
            eq(monitors.type, "synthetic_test"),
            eq(monitors.projectId, project.id),
            eq(monitors.organizationId, organizationId),
            liveMonitor(),
            sql`${monitors.config}->>'testId' = ${id}`,
          ),
        );

      if ((monitorUsage?.count ?? 0) > 0) {
        return {
          success: false as const,
          status: 409,
          error: "Cannot delete test",
          details: `This test is used by ${monitorUsage.count} synthetic monitor(s). Delete the monitor(s) first.`,
        };
      }

      const requirementIds = await requirementIdsOfTests([id], tx); // the delete removes the links
      await removeServiceResourceLinks(tx, "test", [id]);
      // Delete scoped to org/project for defense-in-depth
      await tx
        .delete(tests)
        .where(
          and(
            eq(tests.id, id),
            eq(tests.projectId, project.id),
            eq(tests.organizationId, organizationId),
          ),
        );
      for (const requirementId of requirementIds) await updateCoverageSnapshot(requirementId, tx);

      return { success: true as const, test: existingTest };
    });

    if (!txResult.success) {
      const response: Record<string, string> = { error: txResult.error };
      if ("details" in txResult && txResult.details)
        response.details = txResult.details;
      return NextResponse.json(response, { status: txResult.status });
    }

    await logAuditEvent({
      userId: context.userId,
      organizationId,
      action: "test_deleted",
      resource: "test",
      resourceId: id,
      metadata: {
        testTitle: txResult.test.title,
        testType: txResult.test.type,
        projectId: project.id,
      },
      success: true,
    });

    return NextResponse.json({
      success: true,
      message: "Test deleted successfully",
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : "Authentication required",
        },
        { status: authErrorStatus(error) },
      );
    }
    console.error("Error deleting test:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
