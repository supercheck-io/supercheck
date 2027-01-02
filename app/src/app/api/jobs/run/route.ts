import { liveJob } from "@/lib/deletion/visibility";
import { getExecutionPolicy, type ExecutionPolicy } from "@/lib/execution/execution-policy";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { runs, JobTrigger, tests, jobs, jobTests } from "@/db/schema";
import type { JobType, K6Location } from "@/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import crypto from "crypto";
import {
  addJobToQueue,
  addK6JobToQueue,
  JobExecutionTask,
  K6ExecutionTask,
} from "@/lib/queue";
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { logAuditEvent } from '@/lib/audit-logger';
import { applyVariablesToTestScripts, decodeTestScript } from "@/lib/job-execution-utils";
import { validateK6Script } from "@/lib/k6-validator";
import { polarUsageService } from "@/lib/services/polar-usage.service";
import {
  assertProjectSupportsBrowser,
  LocationWorkloadUnavailableError,
  resolveProjectK6Location,
} from "@/lib/location-registry";
import { buildBillingBlockedResponse } from "@/lib/billing-errors";
import { checkExecutionRateLimit } from "@/lib/execution-rate-limiter";
import {
  buildExecutionQueueErrorResponse,
  buildExecutionRateLimitResponse,
  getSafeExecutionQueueErrorDetails,
  buildExecutionPolicyFailureResponse,
} from "@/lib/execution-api-responses";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { isDeletingError } from "@/lib/deletion/errors";
import { syncJobStatusFromRuns } from "@/lib/job-status-sync";

import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { isUuid } from "@/lib/uuid";
export async function POST(request: NextRequest) {
  let jobId: string | null = null;
  let runId: string | null = null;
  // The worker settles the job status of a run it was given; the rest is settled here.
  let admitted = false;

  try {
    // Check authentication and get project context
    const authCtx = await requireAuthContext();
    const { userId, project, organizationId, isCliAuth } = authCtx;

    // Browser sessions must be same-origin. CLI-token calls do not carry
    // browser Origin headers and are authenticated independently.
    if (!isCliAuth) {
      const originError = requireSameOriginRequest(request);
      if (originError) return originError;
    }
    
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const data = read.body;
    jobId = data.jobId as string;
    const testData = data.tests;
    const trigger = data.trigger as JobTrigger; // Requested trigger from request body
    
    // Validate trigger value
    if (!trigger || !['manual', 'remote'].includes(trigger)) {
      console.error("Invalid trigger value:", trigger);
      return NextResponse.json(
        { error: "Invalid trigger value. Must be 'manual' or 'remote'." },
        { status: 400 }
      );
    }

    // Normalize trigger source: CLI-initiated remote executions should always be tracked as remote.
    const effectiveTrigger: JobTrigger = isCliAuth ? "remote" : trigger;

    const rateLimitResponse = buildExecutionRateLimitResponse(
      await checkExecutionRateLimit(userId, organizationId),
    );
    if (rateLimitResponse) return rateLimitResponse;

    console.log(`Received job execution request:`, { jobId, testCount: testData?.length });
    
    if (!jobId || !testData || !Array.isArray(testData) || testData.length === 0) {
      console.error("Invalid job data:", { jobId, tests: testData });
      return NextResponse.json(
        { error: "Invalid job data. Job ID and tests are required." },
        { status: 400 }
      );
    }

    // A malformed id cannot name a job: answer like an unknown one instead of failing the lookup.
    if (!isUuid(jobId)) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    // Fetch job details to get the organization and project ID
    const jobDetails = await db
      .select({ 
        organizationId: jobs.organizationId, 
        projectId: jobs.projectId,
        jobType: jobs.jobType,
        name: jobs.name,
      })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), liveJob()))
      .limit(1);
    
    if (jobDetails.length === 0) {
      console.error("Job not found:", jobId);
      return NextResponse.json(
        { error: "Job not found" },
        { status: 404 }
      );
    }

    // SECURITY: Verify job belongs to current project before any other checks.
    // This prevents information leakage (e.g. billing state) for jobs the caller doesn't own.
    if (jobDetails[0].projectId !== project.id) {
      console.error("Job does not belong to current project:", { jobId, jobProjectId: jobDetails[0].projectId, currentProjectId: project.id });
      return NextResponse.json(
        { error: "Job not found" },
        { status: 404 }
      );
    }
    
    // Check permission to trigger jobs
    if (authCtx.orgPendingDeletion) return pendingDeletionResponse();
    const canTriggerJobs = checkPermissionWithContext('job', 'trigger', authCtx);
    
    if (!canTriggerJobs) {
      console.warn(`User ${userId} attempted to trigger job ${jobId} without TRIGGER_JOBS permission`);
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to trigger jobs");
    }

    // SECURITY: Validate active subscription before allowing execution.
    // Use organizationId from the authenticated context to avoid IDOR.
    if (!organizationId) {
      return NextResponse.json(
        { error: "Organization not found" },
        { status: 404 }
      );
    }

    let executionPolicy: ExecutionPolicy;
    try {
      executionPolicy = await getExecutionPolicy(organizationId);
    } catch (policyError) {
      return buildExecutionPolicyFailureResponse(policyError);
    }

    // BILLING: Check spending limit hard-stop before allowing execution
    const spendingBlock = executionPolicy.tier === "paid" ? await polarUsageService.shouldBlockUsage(organizationId) : { blocked: false };
    if (spendingBlock.blocked) {
      return NextResponse.json(
        buildBillingBlockedResponse(spendingBlock.reason),
        { status: 402 }
      );
    }
    
    const jobRecord = jobDetails[0];
    const jobType = (jobRecord?.jobType || "playwright") as JobType;
    const isPerformanceJob = jobType === "k6";
    
    // Extract location from request data for all job types
    const requestedLocation = typeof data.location === "string" ? (data.location as string) : undefined;
    
    // Normalize location if needed (mainly for k6, but useful for consistency)
    let resolvedLocation: K6Location | undefined;
    if (isPerformanceJob) {
      try {
        resolvedLocation = (await resolveProjectK6Location(
          project.id,
          requestedLocation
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
        await assertProjectSupportsBrowser(project.id);
      } catch (error) {
        // Only the expected error is user-facing; anything else (e.g. a database
        // failure) must not leak details and is handled by the route's outer catch.
        if (!(error instanceof LocationWorkloadUnavailableError)) throw error;
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }

    runId = crypto.randomUUID();
    const startTime = new Date();
    
    try {
      await db.insert(runs).values({
      id: runId,
      jobId,
      projectId: jobRecord?.projectId ?? null,
      status: "queued", // Start as queued, will be updated after capacity reservation
      startedAt: startTime,
      trigger: effectiveTrigger,
      triggeredByUserId: userId,
      location: (resolvedLocation ?? null) as K6Location | null,
      metadata: {
        jobType,
        ...(isPerformanceJob
          ? {
              executionEngine: "k6",
              location: resolvedLocation,
            }
          : { executionEngine: "playwright" }),
      },
    });
    } catch (insertError) {
      if (isDeletingError(insertError)) return NextResponse.json({ error: "Job not found" }, { status: 404 });
      throw insertError;
    }

    // Also while it waits for a free slot. Before it is queued: a fast worker may set the final status.
    await syncJobStatusFromRuns(db, jobId).catch((error) => console.error("Failed to mark the job as running:", { jobId, error }));
    console.log(`[${jobId}/${runId}] Created queued run record: ${runId}`);

    // Notify listeners that this job is running

    const testScripts: Array<{ id: string; name: string; script: string; type?: string }> = [];
    
    // The job's saved tests are authoritative; the request's `tests` is accepted for
    // backward compatibility but never decides what runs.
    const savedTests = await db
      .select({ id: jobTests.testId })
      .from(jobTests)
      .where(eq(jobTests.jobId, jobId))
      .orderBy(jobTests.orderPosition);

    for (const test of savedTests as Array<{ id: string; name?: string; title?: string; type?: string }>) {
      let testName = test.name || test.title || `Test ${test.id}`;
      let testType: string | undefined = test.type;
      
      // SECURITY: Always validate test ownership against the current project/org,
      // regardless of whether a script is provided in the request payload.
      // This prevents test ID spoofing and ensures audit trail integrity.
      console.log(`[${jobId}/${runId}] Validating ownership and fetching script for test ${test.id}`);
      
      const testResult = await db
        .select({
          id: tests.id,
          title: tests.title,
          script: tests.script,
          type: tests.type,
        })
        .from(tests)
        .where(
          and(
            eq(tests.id, test.id),
            eq(tests.projectId, project.id),
            eq(tests.organizationId, organizationId),
          ),
        )
        .limit(1);
      
      if (testResult.length === 0) {
        console.error(`[${jobId}/${runId}] Test ${test.id} not found or not owned by project, skipping.`);
        continue;
      }

      // Always use the server-side script as the authoritative source. A test without one is sent too: the
      // worker reports it as not run instead of the job passing without it.
      const testScript = await decodeTestScript(testResult[0].script);

      testName = testResult[0].title || testName;
      testType = testResult[0].type ?? testType;
      
      if (isPerformanceJob && testType !== "performance") {
        const errorMessage = `Test ${test.id} is not a performance test and cannot be executed in a k6 job`;
        console.error(`[${jobId}/${runId}] ${errorMessage}`);
        await db
          .update(runs)
          .set({
            status: "failed",
            completedAt: new Date(),
            errorDetails: errorMessage,
          })
          .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
        return NextResponse.json({ error: errorMessage }, { status: 400 });
      }

      if (!isPerformanceJob && testType === "performance") {
        const errorMessage = `Test ${test.id} is a performance (k6) test and cannot be executed in a Playwright job. Create a k6 job to run performance tests.`;
        console.error(`[${jobId}/${runId}] ${errorMessage}`);
        await db
          .update(runs)
          .set({
            status: "failed",
            completedAt: new Date(),
            errorDetails: errorMessage,
          })
          .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
        return NextResponse.json({ error: errorMessage }, { status: 400 });
      }

      if (isPerformanceJob) {
        try {
          const validation = validateK6Script(testScript);
          if (!validation.valid) {
            const errorMessage = validation.errors?.[0] || "Invalid k6 script detected for job execution";
            console.error(`[${jobId}/${runId}] ${errorMessage}`);
            await db
              .update(runs)
              .set({
                status: "failed",
                completedAt: new Date(),
                errorDetails: errorMessage,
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
            `[${jobId}/${runId}] Failed to validate k6 script for test ${test.id}:`,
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
      }
      
      testScripts.push({ id: test.id, name: testName, script: testScript, type: testType });
    }

    if (!testScripts.some((test) => test.script)) {
        console.error(`[${jobId}/${runId}] No valid test scripts found after fetching. Aborting run.`);
        await db.update(runs).set({ status: "failed", completedAt: new Date(), errorDetails: "No valid test scripts found for the job." }).where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
        return NextResponse.json(
            { error: "No valid test scripts could be prepared for the job." },
            { status: 400 }
        );
    }

    console.log(`[${jobId}/${runId}] Prepared ${testScripts.length} test scripts for queuing.`);

    if (isPerformanceJob && testScripts.length !== 1) {
      const errorMessage = "k6 jobs support exactly one performance test";
      await db
        .update(runs)
        .set({ status: "failed", completedAt: new Date(), errorDetails: errorMessage })
        .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
      return NextResponse.json({ error: errorMessage }, { status: 400 });
    }

    // Apply variable resolution using the unified function
    const { processedTestScripts, variableResolution } = await applyVariablesToTestScripts(
      testScripts,
      project.id,
      `[${jobId}/${runId}]`
    );

    try {
      if (isPerformanceJob) {
        const primaryScript = processedTestScripts[0]?.script ?? "";
        const primaryTestId = processedTestScripts[0]?.id ?? testScripts[0]?.id;

        if (!primaryScript || !primaryTestId) {
          const errorMessage = "Unable to prepare k6 script for execution";
          console.error(`[${jobId}/${runId}] ${errorMessage}`);
          await db
            .update(runs)
            .set({
              status: "failed",
              completedAt: new Date(),
              errorDetails: errorMessage,
            })
            .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
          return NextResponse.json({ error: errorMessage }, { status: 400 });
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
          organizationId: jobRecord?.organizationId ?? "",
          projectId: jobRecord?.projectId ?? "",
          location: resolvedLocation,
          jobType,
        };

        const queueResult = await addK6JobToQueue(k6Task, "k6-job-execution");
        admitted = true;
        
        // Update run status based on actual queue result
        try {
          await db
            .update(runs)
            .set({ status: queueResult.status })
            .where(and(eq(runs.id, runId), eq(runs.status, 'queued')));
        } catch (statusError) {
          console.error("Failed to persist admitted K6 run status:", {
            jobId,
            runId,
            error: statusError,
          });
        }

        console.log(
          `[${jobId}/${runId}] K6 job ${queueResult.status} (position: ${queueResult.position ?? "N/A"})`,
        );
      } else {
        const task: JobExecutionTask = {
          jobId: jobId,
          testScripts: processedTestScripts,
          runId: runId,
          originalJobId: jobId,
          trigger: effectiveTrigger,
          organizationId: jobRecord?.organizationId || "",
          projectId: jobRecord?.projectId || "",
          variables: variableResolution.variables,
          secrets: variableResolution.secrets,
          files: variableResolution.files,
          jobType,
        };

        const queueResult = await addJobToQueue(task);
        admitted = true;
        
        // Update run status based on actual queue result
        try {
          await db
            .update(runs)
            .set({ status: queueResult.status })
            .where(and(eq(runs.id, runId), eq(runs.status, 'queued')));
        } catch (statusError) {
          console.error("Failed to persist admitted Playwright run status:", {
            jobId,
            runId,
            error: statusError,
          });
        }

        console.log(
          `[${jobId}/${runId}] Playwright job ${queueResult.status} (position: ${queueResult.position ?? "N/A"})`,
        );
      }

      // Queue admission already succeeded. Do not turn an audit persistence
      // failure into a false enqueue failure or terminal run state.
      try {
        await logAuditEvent({
          userId,
          organizationId,
          action: "job_triggered",
          resource: "job",
          resourceId: jobId,
          metadata: {
            runId,
            trigger: effectiveTrigger,
            testsCount: testScripts.length,
            projectId: project.id,
            projectName: project.name,
            jobType,
            executionEngine: isPerformanceJob ? "k6" : "playwright",
            location: resolvedLocation ?? undefined,
          },
          success: true,
        });
      } catch (auditError) {
        console.error("Failed to record audit event for admitted run:", {
          jobId,
          runId,
          error: auditError,
        });
      }
    } catch (error) {
      console.error("Error processing job:", { jobId, runId, error });
      throw error;
    }

    return NextResponse.json({
      message: "Job execution queued successfully.",
      jobId: jobId,
      runId: runId,
    });
  } catch (error) {
    console.error("Error queuing job:", {
      jobId: jobId || "unknown",
      runId: runId || "unknown",
      error,
    });
    const errorMessage = error instanceof Error ? error.message : "An unknown error occurred";

    // Handle authentication/authorization errors
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    
    if (
      !runId &&
      (errorMessage.includes('No active project found') ||
        errorMessage.includes('not found'))
    ) {
      return NextResponse.json(
        { error: 'Project access denied or not found' },
        { status: 404 }
      );
    }

    if (runId) {
      try {
        await db.update(runs)
          .set({
            status: "failed",
            completedAt: new Date(),
            errorDetails: getSafeExecutionQueueErrorDetails(error),
          })
          .where(and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])));
      } catch (dbError) {
        console.error(`[${jobId || 'unknown'}/${runId}] Failed to update run status to failed after queueing error:`, dbError);
      }
    }

    const queueErrorResponse = buildExecutionQueueErrorResponse(error);
    if (queueErrorResponse) return queueErrorResponse;

    return NextResponse.json(
      {
        success: false,
        error: "Failed to queue job execution",
        jobId: jobId,
        runId: runId,
      },
      { status: 500 }
    );
  } finally {
    if (jobId && runId && !admitted) {
      await syncJobStatusFromRuns(db, jobId).catch((error) => console.error("Failed to settle the job status:", { jobId, error }));
    }
  }
}
