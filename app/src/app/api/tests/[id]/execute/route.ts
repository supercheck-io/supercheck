import { isUuid } from "@/lib/uuid";
import { getExecutionPolicy, ExecutionWorkloadError, type ExecutionPolicy } from "@/lib/execution/execution-policy";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { tests, runs, type K6Location } from "@/db/schema";
import {
  assertProjectSupportsBrowser,
  LocationWorkloadUnavailableError,
  resolveProjectK6Location,
} from "@/lib/location-registry";
import { eq, and, inArray } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import {
  addK6TestToQueue,
  addTestToQueue,
  K6ExecutionTask,
  TestExecutionTask,
} from "@/lib/queue";
import { validateK6Script } from "@/lib/k6-validator";
import { resolveProjectVariables } from "@/lib/variable-resolver";
import { randomUUID } from "crypto";
import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
import { polarUsageService } from "@/lib/services/polar-usage.service";
import { buildBillingBlockedResponse } from "@/lib/billing-errors";
import { checkExecutionRateLimit } from "@/lib/execution-rate-limiter";
import { decodeStoredTestScript } from "@/lib/test-script";
import {
  buildExecutionQueueErrorResponse,
  buildExecutionRateLimitResponse,
  getSafeExecutionQueueErrorDetails,
  buildExecutionPolicyFailureResponse,
} from "@/lib/execution-api-responses";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";
declare const Buffer: {
  from(data: string, encoding: string): { toString(encoding: string): string };
};

/**
 * POST /api/tests/[id]/execute
 * Execute a single test (both Playwright and k6 performance tests)
 */
type ExecuteContext = {
  params: Promise<{ id: string }>;
};

export async function POST(request: NextRequest, context: ExecuteContext) {
  let createdRunId: string | null = null;

  try {
    const authCtx = await requireAuthContext();
    if (!authCtx.isCliAuth) {
      const originError = requireSameOriginRequest(request);
      if (originError) return originError;
    }

    const { userId, project, organizationId } = authCtx;
    const params = await context.params;
    const testId = params.id;

    // Check permission
    if (authCtx.orgPendingDeletion) return pendingDeletionResponse();
    const canExecute = checkPermissionWithContext("test", "run", authCtx);

    if (!canExecute) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to execute tests");
    }

    if (!isUuid(testId)) return NextResponse.json({ error: "Test not found" }, { status: 404 });
    const rateLimitResponse = buildExecutionRateLimitResponse(
      await checkExecutionRateLimit(userId, organizationId),
    );
    if (rateLimitResponse) return rateLimitResponse;

    let executionPolicy: ExecutionPolicy;
    try {
      executionPolicy = await getExecutionPolicy(organizationId);
    } catch (error) {
      return buildExecutionPolicyFailureResponse(error);
    }
    const spendingBlock = executionPolicy.tier === "paid" ? await polarUsageService.shouldBlockUsage(organizationId) : { blocked: false };
    if (spendingBlock.blocked) return NextResponse.json(buildBillingBlockedResponse(spendingBlock.reason), { status: 402 });

    // Fetch test
    const test = await db.query.tests.findFirst({
      where: eq(tests.id, testId),
    });

    if (!test) {
      return NextResponse.json({ error: "Test not found" }, { status: 404 });
    }

    // Verify test belongs to the current project
    if (
      test.projectId !== project.id ||
      test.organizationId !== organizationId
    ) {
      return NextResponse.json({ error: "Test not found" }, { status: 404 });
    }

    // Parse request body (may contain location for k6 tests)
    const read = await readJsonBody(request, undefined, { optional: true });
    if (read instanceof NextResponse) return read;
    const requestedLocation: string | undefined =
      typeof read.body.location === "string" ? read.body.location : undefined;


    if (test.type !== "performance") {
      try {
        await assertProjectSupportsBrowser(project.id);
      } catch (error) {
        // Only the expected error is user-facing; anything else (e.g. a database
        // failure) must not leak details and is handled by the route's outer catch.
        if (!(error instanceof LocationWorkloadUnavailableError)) throw error;
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }

    // Resolve location and validate k6 script only for performance tests
    let resolvedLocation: K6Location | undefined;
    if (test.type === "performance") {
      try {
        resolvedLocation = (await resolveProjectK6Location(
          project.id,
          requestedLocation
        )) as K6Location;
      } catch (error) {
        return NextResponse.json(
          {
            error:
              error instanceof Error ? error.message : "Invalid location requested",
          },
          { status: 400 }
        );
      }
      try {
        const decodedScript = decodeStoredTestScript(test.script);
        const validation = validateK6Script(decodedScript);

        if (!validation.valid) {
          return NextResponse.json(
            {
              error: "Invalid k6 script",
              details: validation.errors,
              warnings: validation.warnings,
            },
            { status: 400 }
          );
        }
      } catch {
        return NextResponse.json(
          { error: "Failed to validate k6 script" },
          { status: 400 }
        );
      }
    }

    // Create run record
    const runId = randomUUID();
    const [run] = await db
      .insert(runs)
      .values({
        id: runId,
        jobId: null, // Single test execution has no job
        projectId: project.id,
        status: "queued", // Start as queued - capacity manager will update to running
        trigger: "manual",
        triggeredByUserId: userId,
        location: test.type === "performance" ? resolvedLocation : null,
        metadata: {
          source: "playground",
          testId: test.id,
          testType: test.type,
          location: test.type === "performance" ? resolvedLocation : undefined,
        },
        startedAt: new Date(),
      })
      .returning();
    createdRunId = run.id;

    // Decode script
    const decodedScript = decodeStoredTestScript(test.script);

    // Resolve project variables and secrets for runtime helper injection in worker
    const variableResolution = await resolveProjectVariables(project.id);

    // Enqueue based on test type
    let queueStatus: "running" | "queued" = "queued";
    let queuePosition: number | undefined;

    if (test.type === "performance") {
      const k6Task: K6ExecutionTask = {
        runId: run.id,
        jobId: null,
        testId: test.id,
        script: decodedScript,
        variables: variableResolution.variables,
        secrets: variableResolution.secrets,
        files: variableResolution.files,
        tests: [
          {
            id: test.id,
            script: decodedScript,
          },
        ],
        organizationId: test.organizationId ?? "",
        projectId: test.projectId ?? "",
        location: resolvedLocation,
      };

      const queueResult = await addK6TestToQueue(k6Task, "k6-single-test-execution");
      queueStatus = queueResult.status;
      queuePosition = queueResult.position;
    } else {
      const playwrightTask: TestExecutionTask = {
        testId: test.id,
        code: decodedScript,
        variables: variableResolution.variables,
        secrets: variableResolution.secrets,
        files: variableResolution.files,
        runId: run.id,
        organizationId: test.organizationId ?? "",
        projectId: test.projectId ?? "",
        ...(test.type === "agent" ? { testType: "agent" as const } : {}),
      };

      const queueResult = await addTestToQueue(playwrightTask);
      queueStatus = queueResult.status;
      queuePosition = queueResult.position;
    }

    // The worker can start, or finish, the run before the queue answers: only a run still waiting takes the queue's status.
    try {
      await db
        .update(runs)
        .set({ status: queueStatus })
        .where(and(eq(runs.id, run.id), eq(runs.status, "queued")));
    } catch (statusError) {
      console.error(
        `[Test Execute API] Failed to persist admitted run status for ${run.id}:`,
        statusError,
      );
    }

    // Counted by the dashboard's playground executions, like POST /api/test. Best-effort: the run is already admitted.
    try {
      await logAuditEvent({
        userId,
        organizationId,
        action: "playground_test_executed",
        resource: "test",
        resourceId: test.id,
        metadata: {
          projectId: project.id,
          projectName: project.name,
          executionMethod: "saved_test",
          testType: test.type,
          runId: run.id,
          location: test.type === "performance" ? resolvedLocation : undefined,
        },
        success: true,
      });
    } catch (auditError) {
      console.error(`[Test Execute API] Failed to record audit event for admitted run ${run.id}:`, auditError);
    }

    return NextResponse.json({
      runId: run.id,
      status: queueStatus,
      position: queuePosition,
      testType: test.type,
      location: test.type === "performance" ? resolvedLocation : undefined,
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    if (createdRunId) {
      try {
        await db
          .update(runs)
          .set({
            status: "failed",
            completedAt: new Date(),
            errorDetails: getSafeExecutionQueueErrorDetails(error),
          })
          .where(and(eq(runs.id, createdRunId), inArray(runs.status, ['queued', 'running'])));
      } catch (statusError) {
        console.error(
          `[Test Execute API] Failed to finalize rejected run ${createdRunId}:`,
          statusError,
        );
      }
    }

    const queueErrorResponse = buildExecutionQueueErrorResponse(error);
    if (queueErrorResponse) return queueErrorResponse;

    console.error("Error executing test:", error);
    return NextResponse.json(
      { error: "Failed to execute test" },
      { status: 500 }
    );
  }
}
