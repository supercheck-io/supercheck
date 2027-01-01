import { liveJob } from "@/lib/deletion/visibility";
import { getJobTriggerBaseUrl } from "@/lib/deprecated-env";
import { getExecutionPolicy, ExecutionWorkloadError, type ExecutionPolicy } from "@/lib/execution/execution-policy";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { jobs, apikey, runs, JobTrigger, user, projects } from "@/db/schema";
import type { JobType, K6Location } from "@/db/schema";
import { eq, sql, and, inArray, or, isNull } from "drizzle-orm";
import crypto from "crypto";
import {
  addJobToQueue,
  addK6JobToQueue,
  assertExecutionQueueReady,
  JobExecutionTask,
  K6ExecutionTask,
} from "@/lib/queue";
import { prepareJobTestScripts } from "@/lib/job-execution-utils";
import { validateK6Script } from "@/lib/k6-validator";
import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
import { polarUsageService } from "@/lib/services/polar-usage.service";
import {
  apiKeyRateLimiter,
  parseRateLimitConfig,
  createRateLimitHeaders,
} from "@/lib/api-key-rate-limiter";
import { hashApiKey } from "@/lib/security/api-key-hash";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext, hasPermissionForUser } from "@/lib/rbac/middleware";
import {
  assertProjectSupportsBrowser,
  LocationWorkloadUnavailableError,
  resolveProjectK6Location,
} from "@/lib/location-registry";
import { buildBillingBlockedResponse } from "@/lib/billing-errors";
import {
  buildExecutionQueueErrorResponse,
  buildExecutionRateLimitResponse,
  getSafeExecutionQueueErrorDetails,
  buildExecutionPolicyFailureResponse,
} from "@/lib/execution-api-responses";
import { isDeletingError } from "@/lib/deletion/errors";
import { syncJobStatusFromRuns } from "@/lib/job-status-sync";

import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
// POST /api/jobs/[id]/trigger - Trigger job remotely via API key
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let apiKeyUsed: string | null = null;
  let createdRunId: string | null = null;
  // The worker settles the job status of a run it was given; the rest is settled here.
  let admitted = false;

  try {
    const { id } = await params;
    const jobId = id;

    // Validate UUID format for job ID
    if (
      !jobId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        jobId
      )
    ) {
      return NextResponse.json(
        {
          error: "Invalid job ID format",
          message: "Job ID must be a valid UUID",
        },
        { status: 400 }
      );
    }

    // Get API key from headers (Bearer token only)
    const authHeader = request.headers.get("authorization");
    const apiKeyFromHeader = authHeader?.replace(/^Bearer\s+/i, "");

    if (!apiKeyFromHeader) {
      return NextResponse.json(
        {
          error: "API key required",
          message: "Include API key as Bearer token in Authorization header",
        },
        { status: 401 }
      );
    }

    // Basic API key format validation
    const trimmedApiKey = apiKeyFromHeader.trim();
    if (!trimmedApiKey || trimmedApiKey.length < 10) {
      return NextResponse.json(
        {
          error: "Invalid API key format",
          message: "API key must be at least 10 characters long",
        },
        { status: 401 }
      );
    }

    apiKeyUsed = trimmedApiKey.substring(0, 8); // For logging purposes

    // API keys use deterministic SHA-256 hashes, so use the indexed hash for a
    // constant-size lookup instead of loading and iterating every key on a job.
    const presentedKeyHash = hashApiKey(trimmedApiKey);
    const apiKeysForJob = await db
      .select({
        id: apikey.id,
        name: apikey.name,
        key: apikey.key, // This is now the hash
        enabled: apikey.enabled,
        expiresAt: apikey.expiresAt,
        jobId: apikey.jobId,
        userId: apikey.referenceId,
        lastRequest: apikey.lastRequest,
        requestCount: apikey.requestCount,
        rateLimitEnabled: apikey.rateLimitEnabled,
        rateLimitTimeWindow: apikey.rateLimitTimeWindow,
        rateLimitMax: apikey.rateLimitMax,
        banned: user.banned,
        banExpires: user.banExpires,
      })
      .from(apikey)
      .innerJoin(user, eq(user.id, apikey.referenceId))
      .where(and(
        eq(apikey.jobId, jobId),
        eq(apikey.enabled, true),
        eq(apikey.key, presentedKeyHash),
      ))
      .limit(1);

    const matchedKey = apiKeysForJob[0] ?? null;

    // A banned owner's key stops working like every other owner-bound credential. Same answer
    // as an unknown key, so a response never reveals that the owner is banned.
    if (!matchedKey || !isCredentialOwnerActive(matchedKey)) {
      console.warn(
        `Invalid API key attempted: ${apiKeyUsed}... for job ${jobId}`
      );
      return NextResponse.json(
        {
          error: "Invalid API key",
          message: "The provided API key is invalid or has been revoked",
        },
        { status: 401 }
      );
    }
    
    const apiKeyResult = [matchedKey]; // Keep existing variable name for minimal changes below

    const key = apiKeyResult[0];

    // Check if API key is enabled
    if (!key.enabled) {
      console.warn(
        `Disabled API key attempted: ${key.name} (${key.id}) for job ${jobId}`
      );
      return NextResponse.json(
        {
          error: "API key disabled",
          message: "This API key has been disabled",
        },
        { status: 401 }
      );
    }

    // Check if API key has expired
    if (key.expiresAt && new Date() > key.expiresAt) {
      console.warn(
        `Expired API key attempted: ${key.name} (${key.id}) for job ${jobId}`
      );
      return NextResponse.json(
        {
          error: "API key expired",
          message: `This API key expired on ${key.expiresAt.toISOString()}`,
        },
        { status: 401 }
      );
    }

    // ========================================
    // RATE LIMIT CHECK - Enforce API key rate limits
    // ========================================
    const rateLimitConfig = parseRateLimitConfig({
      rateLimitEnabled: key.rateLimitEnabled,
      rateLimitTimeWindow: key.rateLimitTimeWindow,
      rateLimitMax: key.rateLimitMax,
    });

    // First Redis use and before any write: during an outage this answers 503 instead of hanging.
    await assertExecutionQueueReady();

    const rateLimitResult = await apiKeyRateLimiter.checkAndIncrement(
      key.id,
      rateLimitConfig
    );

    // The limiter failed after the queue check passed: the key is not over its limit.
    if (rateLimitResult.unavailable) {
      return buildExecutionRateLimitResponse({ allowed: false, reason: "unavailable", retryAfter: rateLimitResult.retryAfter ?? 60 })!;
    }

    if (!rateLimitResult.allowed) {
      console.warn(
        `Rate limit exceeded for API key: ${key.name} (${key.id}) - ` +
          `${rateLimitResult.remaining}/${rateLimitResult.limit} remaining, ` +
          `retry after ${rateLimitResult.retryAfter}s`
      );

      return NextResponse.json(
        {
          error: "Rate limit exceeded",
          message: `API key rate limit exceeded. Retry after ${rateLimitResult.retryAfter} seconds.`,
          limit: rateLimitResult.limit,
          remaining: rateLimitResult.remaining,
          resetAt: rateLimitResult.resetAt.toISOString(),
        },
        {
          status: 429,
          headers: createRateLimitHeaders(rateLimitResult),
        }
      );
    }

    // Validate that the API key is authorized for this specific job
    if (key.jobId !== jobId) {
      console.warn(
        `API key unauthorized for job: ${key.name} attempted job ${jobId}, authorized for ${key.jobId}`
      );
      return NextResponse.json(
        {
          error: "API key not authorized for this job",
          message: "This API key does not have permission to trigger this job",
        },
        { status: 403 }
      );
    }

    // Check if job exists and is in a valid state
    const jobResult = await db
      .select({
        id: jobs.id,
        name: jobs.name,
        status: jobs.status,
        createdByUserId: jobs.createdByUserId,
        organizationId: jobs.organizationId,
        projectId: jobs.projectId,
        jobType: jobs.jobType,
      })
      .from(jobs)
      // Jobs keep their trigger keys after project deletion; only active projects may run (as for CLI tokens).
      .leftJoin(projects, eq(projects.id, jobs.projectId))
      .where(and(eq(jobs.id, jobId), liveJob(), or(isNull(jobs.projectId), eq(projects.status, "active"))))
      .limit(1);

    if (jobResult.length === 0) {
      return NextResponse.json(
        { error: "Job not found", message: "The specified job does not exist" },
        { status: 404 }
      );
    }

    const job = jobResult[0];

    // Trigger keys carry no role, so this is the pending-deletion gate for them (fresh read: it admits work).
    if (await isOrgPendingDeletion(job.organizationId, { fresh: true })) return pendingDeletionResponse();

    // Validate organization ID exists
    if (!job.organizationId) {
      return NextResponse.json(
        { error: "Organization ID is required for subscription validation" },
        { status: 400 }
      );
    }

    // The key acts as its owner, so it can do no more than the owner can do today. This covers
    // demotion, removal from the project or org, and a key minted while its owner was being removed.
    // A job without a project would only be checked at org level, so it is refused outright.
    const ownerCanTrigger =
      !!job.projectId &&
      (await hasPermissionForUser(key.userId, "job", "trigger", {
        organizationId: job.organizationId,
        projectId: job.projectId,
      }));
    if (!ownerCanTrigger) {
      console.warn(
        `API key owner lacks job trigger permission: ${key.name} (${key.id}) for job ${jobId}`
      );
      return NextResponse.json(
        {
          error: "API key not authorized for this job",
          message: "The owner of this API key no longer has permission to trigger this job",
        },
        { status: 403 }
      );
    }

    let executionPolicy: ExecutionPolicy;
    try {
      executionPolicy = await getExecutionPolicy(job.organizationId);
    } catch (error) {
      return buildExecutionPolicyFailureResponse(error);
    }
    const spendingBlock = executionPolicy.tier === "paid" ? await polarUsageService.shouldBlockUsage(job.organizationId) : { blocked: false };
    if (spendingBlock.blocked) {
      return NextResponse.json(buildBillingBlockedResponse(spendingBlock.reason), { status: 402 });
    }

    const jobType = (job.jobType || "playwright") as JobType;
    const isPerformanceJob = jobType === "k6";
    const locationParam = isPerformanceJob
      ? (request.nextUrl.searchParams.get("location") ?? undefined)
      : undefined;
    let resolvedLocation: K6Location | null = null;
    if (isPerformanceJob) {
      try {
        resolvedLocation = (await resolveProjectK6Location(
          job.projectId!,
          locationParam
        )) as K6Location;
      } catch (error) {
        return NextResponse.json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Invalid location requested",
          },
          { status: 400 }
        );
      }
    }


    if (!isPerformanceJob) {
      try {
        await assertProjectSupportsBrowser(job.projectId!);
      } catch (error) {
        // Only the expected error is user-facing; anything else (e.g. a database
        // failure) must not leak details and is handled by the route's outer catch.
        if (!(error instanceof LocationWorkloadUnavailableError)) throw error;
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }

    // Parse optional request body for additional parameters (currently not used but reserved for future features)
    try {
      const body = await request.text();
      if (body && body.trim()) {
        JSON.parse(body); // Validate JSON format but don't store
      }
    } catch {
      // Ignore JSON parsing errors for optional body
      console.warn(
        `Invalid JSON in trigger request body for job ${jobId}, proceeding with defaults`
      );
    }

    // Update API key usage statistics atomically to prevent race conditions
    const now = new Date();
    try {
      await db
        .update(apikey)
        .set({
          lastRequest: now,
          // Atomic increment to prevent race conditions with concurrent requests
          requestCount: sql`COALESCE(${apikey.requestCount}::integer, 0) + 1`,
        })
        .where(eq(apikey.id, key.id));
    } catch (error) {
      // Log but don't fail the request - usage tracking is non-critical
      console.error(
        `[Job Trigger] Failed to update API key usage (non-critical):`,
        error
      );
    }

    // Create run record
    const runId = crypto.randomUUID();
    const startTime = new Date();

    try {
      await db.insert(runs).values({
      id: runId,
      jobId,
      projectId: job.projectId,
      status: "queued", // Start as queued - capacity manager will update to running
      startedAt: startTime,
      trigger: "remote" as JobTrigger,
      triggeredByUserId: key.userId,
      location: resolvedLocation,
      metadata: {
        jobType,
        source: "api-trigger",
        // Snapshot: the key may be renamed or deleted later.
        triggerKeyName: key.name || "API key",
        ...(isPerformanceJob
          ? { executionEngine: "k6", location: resolvedLocation }
          : { executionEngine: "playwright" }),
      },
    });
    } catch (insertError) {
      if (isDeletingError(insertError)) return NextResponse.json({ error: "Job not found" }, { status: 404 });
      throw insertError;
    }
    createdRunId = runId;
    // Also while it waits for a free slot. Before it is queued: a fast worker may set the final status.
    await syncJobStatusFromRuns(db, jobId).catch((error) => console.error("Failed to mark the job as running:", { jobId, error }));

    console.log(
      `[${jobId}/${runId}] Created queued test run record: ${runId}`
    );

    // Use unified test script preparation with proper variable resolution
    const { testScripts: processedTestScripts, variableResolution } =
      await prepareJobTestScripts(
        jobId,
        job.projectId || "",
        runId,
        `[${jobId}/${runId}]`
      );

    let queueStatus: "running" | "queued" = "queued";
    let queuePosition: number | undefined;

    try {
      if (isPerformanceJob) {
        const primaryScript = processedTestScripts[0]?.script ?? "";
        const primaryTestId = processedTestScripts[0]?.id;
        const primaryType = processedTestScripts[0]?.type;

        if (!primaryTestId || !primaryScript) {
          await db
            .update(runs)
            .set({
              status: "failed",
              completedAt: new Date(),
              errorDetails: "Unable to prepare k6 script for execution",
            })
            .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));

          return NextResponse.json(
            { error: "Unable to prepare k6 script for execution" },
            { status: 400 }
          );
        }

        if (primaryType && primaryType !== "performance") {
          await db
            .update(runs)
            .set({
              status: "failed",
              completedAt: new Date(),
              errorDetails: "k6 jobs require performance tests",
            })
            .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));

          return NextResponse.json(
            { error: "k6 jobs require performance tests" },
            { status: 400 }
          );
        }

        if (processedTestScripts.length !== 1) {
          await db
            .update(runs)
            .set({
              status: "failed",
              completedAt: new Date(),
              errorDetails: "k6 jobs support exactly one performance test",
            })
            .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));

          return NextResponse.json(
            { error: "k6 jobs support exactly one performance test" },
            { status: 400 }
          );
        }

        try {
          const validation = validateK6Script(primaryScript);
          if (!validation.valid) {
            await db
              .update(runs)
              .set({
                status: "failed",
                completedAt: new Date(),
                errorDetails: validation.errors?.[0] || "Invalid k6 script",
              })
              .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));

            return NextResponse.json(
              {
                error: "Invalid k6 script",
                details: validation.errors,
                warnings: validation.warnings,
              },
              { status: 400 }
            );
          }
        } catch (validationError) {
          console.error(
            `[${jobId}/${runId}] Failed to validate k6 script:`,
            validationError
          );
          await db
            .update(runs)
            .set({
              status: "failed",
              completedAt: new Date(),
              errorDetails: "Failed to validate k6 script",
            })
            .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));

          return NextResponse.json(
            { error: "Failed to validate k6 script" },
            { status: 400 }
          );
        }

        const k6Task: K6ExecutionTask = {
          runId,
          jobId,
          testId: primaryTestId,
          script: primaryScript,
          variables: variableResolution.variables,
          secrets: variableResolution.secrets,
          files: variableResolution.files,
          tests: processedTestScripts.map((script) => ({
            id: script.id,
            script: script.script,
          })),
          organizationId: job.organizationId ?? "",
          projectId: job.projectId ?? "",
          location: resolvedLocation,
        };

        const queueResult = await addK6JobToQueue(k6Task, "k6-job-execution");
        admitted = true;
        queueStatus = queueResult.status;
        queuePosition = queueResult.position;

        // Update run status based on actual queue result
        try {
          await db
            .update(runs)
            .set({ status: queueResult.status })
            .where(and(eq(runs.id, runId), eq(runs.status, 'queued')));
        } catch (statusError) {
          console.error(
            `[${jobId}/${runId}] Failed to persist admitted K6 run status:`,
            statusError,
          );
        }

        console.log(`[${jobId}/${runId}] K6 job ${queueResult.status} (position: ${queueResult.position ?? 'N/A'})`);
      } else {
        const task: JobExecutionTask = {
          jobId: jobId,
          testScripts: processedTestScripts,
          runId: runId,
          originalJobId: jobId,
          trigger: "remote",
          organizationId: job.organizationId || "",
          projectId: job.projectId || "",
          variables: variableResolution.variables,
          secrets: variableResolution.secrets,
          files: variableResolution.files,
          jobType,
        };

        const queueResult = await addJobToQueue(task);
        admitted = true;
        queueStatus = queueResult.status;
        queuePosition = queueResult.position;

        // Update run status based on actual queue result
        try {
          await db
            .update(runs)
            .set({ status: queueResult.status })
            .where(and(eq(runs.id, runId), eq(runs.status, 'queued')));
        } catch (statusError) {
          console.error(
            `[${jobId}/${runId}] Failed to persist admitted Playwright run status:`,
            statusError,
          );
        }

        console.log(`[${jobId}/${runId}] Playwright job ${queueResult.status} (position: ${queueResult.position ?? 'N/A'})`);
      }
    } catch (error) {
      const queueErrorResponse = buildExecutionQueueErrorResponse(error);
      if (queueErrorResponse) {
        try {
          await db
            .update(runs)
            .set({
              status: "failed",
              completedAt: new Date(),
              errorDetails: getSafeExecutionQueueErrorDetails(error),
            })
            .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
        } catch (statusError) {
          console.error(
            `[Job Trigger API] Failed to finalize rejected run ${runId}:`,
            statusError,
          );
        }
        return queueErrorResponse;
      }

      // For other errors, log and re-throw
      console.error(`[${jobId}/${runId}] Error adding job to queue:`, error);
      throw error;
    }

    // Log successful API key usage
    console.log(
      `Job ${jobId} triggered successfully via API key ${key.name} (${key.id})`
    );

    return NextResponse.json({
      success: true,
      message: "Job triggered successfully",
      data: {
        jobId: jobId,
        jobName: job.name,
        runId: runId,
        status: queueStatus,
        position: queuePosition,
        testCount: processedTestScripts.length,
        triggeredBy: key.name,
        triggeredAt: now.toISOString(),
      },
    });
  } catch (error) {
    console.error(`Error triggering job via API key ${apiKeyUsed}...:`, error);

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
          `[Job Trigger API] Failed to finalize rejected run ${createdRunId}:`,
          statusError,
        );
      }
    }

    const queueErrorResponse = buildExecutionQueueErrorResponse(error);
    if (queueErrorResponse) return queueErrorResponse;

    return NextResponse.json(
      {
        error: "Failed to trigger job",
        message: "The job could not be queued",
      },
      { status: 500 }
    );
  } finally {
    if (createdRunId && !admitted) {
      const { id: jobId } = await params;
      await syncJobStatusFromRuns(db, jobId).catch((error) => console.error("Failed to settle the job status:", { jobId, error }));
    }
  }
}

// GET /api/jobs/[id]/trigger - Get trigger information (authenticated, tenant-scoped)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // SECURITY: Require authentication and project context
    const authCtx = await requireAuthContext();
    const { project, organizationId } = authCtx;

    // Check permission to view job trigger info
    const canView = checkPermissionWithContext("job", "view", authCtx);
    if (!canView) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const { id: jobId } = await params;

    // Validate UUID format
    if (
      !jobId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        jobId
      )
    ) {
      return NextResponse.json(
        { error: "Invalid job ID format" },
        { status: 400 }
      );
    }

    // SECURITY: Scope query by organizationId and projectId to prevent cross-tenant access
    const jobResult = await db
      .select({
        id: jobs.id,
        name: jobs.name,
        status: jobs.status,
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.projectId, project.id),
          eq(jobs.organizationId, organizationId),
          liveJob()
        )
      )
      .limit(1);

    if (jobResult.length === 0) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    const job = jobResult[0];
    const triggerUrl = `${getJobTriggerBaseUrl(request.nextUrl.origin)}/api/jobs/${jobId}/trigger`;

    return NextResponse.json({
      success: true,
      job: {
        id: job.id,
        name: job.name,
        status: job.status,
      },
      triggerUrl,
      documentation: {
        method: "POST",
        headers: {
          Authorization: "Bearer YOUR_API_KEY",
          "Content-Type": "application/json",
        },
        description: "Trigger this job remotely using your API key as a Bearer token",
        example: `curl -X POST "${triggerUrl}" -H "Authorization: Bearer YOUR_API_KEY" -H "Content-Type: application/json"`,
        notes: [
          "Replace YOUR_API_KEY with the API key created for this job",
          "API key must be associated with this specific job",
          "Rate limits apply based on API key configuration",
        ],
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error getting trigger information:", error);
    return NextResponse.json(
      { error: "Failed to get trigger information" },
      { status: 500 }
    );
  }
}
