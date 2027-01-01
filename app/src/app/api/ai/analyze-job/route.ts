import { liveJob, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { getClientIP } from "@/lib/session-security";
import { NextRequest, NextResponse } from "next/server";
import { AIStreamingService } from "@/lib/ai/ai-streaming-service";
import { AuthService } from "@/lib/ai/ai-security";
import { isAiRateLimitError } from "@/lib/ai/ai-rate-limit-error";
import { validateAIConfiguration } from "@/lib/ai/ai-provider";
import { AIPromptBuilder } from "@/lib/ai/ai-prompts";
import { getActiveOrganization } from "@/lib/session";
import { reserveAICredit } from "@/lib/ai/ai-credit-reservation";
import { headers } from "next/headers";
import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";
import { runs, jobs, reports, k6PerformanceRuns, tests } from "@/db/schema";
import { eq, and, sql, inArray } from "drizzle-orm";
import { getS3FileContentFromUrl, getS3FileContent } from "@/lib/s3-proxy";
import { requireAuthContext, authErrorStatus, AuthError } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { runHasReport } from "@/lib/run-report";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";


interface AnalyzeJobRequest {
  runId: string;
}

// Validate request body
function validateRequest(body: Record<string, unknown>): AnalyzeJobRequest {
  if (!body.runId || typeof body.runId !== "string") {
    throw new Error("Invalid runId parameter");
  }

  // Validate UUID format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(body.runId)) {
    throw new Error("Invalid runId format");
  }

  return { runId: body.runId };
}

// Fetch HTML report content from S3
async function getTestReportContent(reportS3Url: string): Promise<string | null> {
  try {
    if (!reportS3Url) return null;
    
    // Check if it's just a key without bucket prefix - use default test bucket
    if (!reportS3Url.startsWith("s3://") && !reportS3Url.includes("/")) {
      const testBucketName = process.env.S3_TEST_BUCKET_NAME || "playwright-test-artifacts";
      return await getS3FileContent(testBucketName, reportS3Url);
    }
    
    // Otherwise, parse the full S3 URL
    return await getS3FileContentFromUrl(reportS3Url);
  } catch (error) {
    console.error("[AI Analyze Job] Error fetching test report:", error);
    return null;
  }
}

export async function POST(request: NextRequest) {
  let refundCredit: (() => Promise<void>) | undefined;
  try {
    // Step 1: Parse and validate input. Invalid input is a 400, never a 500; an anonymous caller still gets 401.
    const read = await readJsonBody(request);
    let input: ReturnType<typeof validateRequest>;
    try {
      if (read instanceof NextResponse) throw read;
      input = validateRequest(read.body);
    } catch (error) {
      await AuthService.validateUserAccess(request, "");
      if (error instanceof NextResponse && error.status === 413) return error;
      return NextResponse.json(
        { success: false, reason: "invalid_request", message: "Invalid request body" },
        { status: 400 },
      );
    }
    const { runId } = input;

    // Step 2: Authentication and authorization
    const session = await AuthService.validateUserAccess(request, runId);
    const authContext = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authContext.isCliAuth);
    if (originError) return originError;

    // Spends AI credits and sends run data to the model, so it needs the same level as AI fix (update), not view.
    if (!checkPermissionWithContext("job", "update", authContext)) {
      return NextResponse.json(
        { success: false, reason: "forbidden", message: "You do not have permission to use AI analysis in this project" },
        { status: 403 },
      );
    }

    // Step 3: Rate limiting check
    const headersList = await headers();
    const clientIp = getClientIP(headersList);

    await AuthService.checkRateLimit({
      userId: session.user.id,
      orgId: session.user.organizationId,
      ip: clientIp,
      tier: session.tier,
    });

    // Step 4: Check subscription and AI credits in cloud mode
    const activeOrg = await getActiveOrganization();
    if (!activeOrg) {
      return NextResponse.json(
        { success: false, reason: "organization_required", message: "Select an organization before using AI features." },
        { status: 400 },
      );
    }
    if (activeOrg.id !== authContext.organizationId) {
      return NextResponse.json(
        { success: false, reason: "organization_mismatch", message: "Organization changed. Refresh and try again." },
        { status: 403 },
      );
    }
    if (activeOrg) {
      const { subscriptionService } = await import("@/lib/services/subscription-service");
      
      try {
        await subscriptionService.blockUntilSubscribed(activeOrg.id);
        await subscriptionService.requireValidPolarCustomer(activeOrg.id);
      } catch (error) {
        return NextResponse.json(
          {
            success: false,
            reason: "subscription_required",
            message:
              error instanceof Error
                ? error.message
                : "Subscription required to use AI features",
            guidance: "Please subscribe to a plan at /billing to use AI Analyze",
          },
          { status: 402 }
        );
      }


    }

    // Step 5: Fetch run data with report
    const runResult = await db
      .select({
        id: runs.id,
        projectId: runs.projectId,
        jobId: runs.jobId,
        status: runs.status,
        durationMs: runs.durationMs,
        startedAt: runs.startedAt,
        completedAt: runs.completedAt,
        logs: runs.logs,
        errorDetails: runs.errorDetails,
        trigger: runs.trigger,
        metadata: runs.metadata,
        reportUrl: reports.s3Url,
      })
      .from(runs)
      .leftJoin(
        reports,
        and(
          sql`${reports.entityId} = ${runs.id}::text`,
          inArray(reports.entityType, ["job", "k6_job"])
        )
      )
      .where(and(eq(runs.id, runId), eq(runs.projectId, authContext.project.id), liveRunOfLiveJob(runs.jobId)))
      .limit(1);

    const run = runResult[0];

    if (!run || run.projectId !== authContext.project.id) {
      return NextResponse.json(
        { success: false, message: "Run not found" },
        { status: 404 }
      );
    }

    // Step 6: Fetch associated job data and verify org ownership
    let jobData = null;
    if (run.jobId) {
      jobData = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.id, run.jobId), liveJob()))
        .limit(1)
        .then((rows) => rows[0]);

      // Verify job belongs to user's organization
      if (!jobData || jobData.organizationId !== authContext.organizationId) {
        return NextResponse.json(
          { success: false, message: "Run not found" },
          { status: 404 }
        );
      }
    }


    // A single-test run has no job: its type and title come from the test it ran.
    const runMeta = (run.metadata ?? {}) as { testId?: unknown; testType?: unknown };
    let testRef: { id: string; name: string; type: string } | null = null;
    if (!jobData && typeof runMeta.testType === "string") {
      const testId = typeof runMeta.testId === "string" && isUuid(runMeta.testId) ? runMeta.testId : null;
      const [test] = testId
        ? await db
            .select({ title: tests.title })
            .from(tests)
            .where(and(eq(tests.id, testId), eq(tests.projectId, authContext.project.id)))
            .limit(1)
        : [];
      testRef = {
        id: testId ?? run.id,
        name: test?.title ?? "Playground test",
        // Only browser tests get Playwright guidance; agent, API, database and custom keep their own type.
        type: runMeta.testType === "performance" ? "k6" : runMeta.testType === "browser" ? "playwright" : runMeta.testType,
      };
    }
    const runType = jobData?.jobType ?? testRef?.type;

    // Step 7: For Playwright jobs, fetch HTML report if available
    let testReportHtml: string | null = null;
    const isPlaywright = runType === "playwright";
    const isK6 = runType === "k6";
    
    if (isPlaywright && run.reportUrl) {
      testReportHtml = await getTestReportContent(run.reportUrl);
    }

    // For k6 jobs, the results live in the k6 summary, scoped to this run's project and org
    let k6SummaryJson: string | undefined;
    if (isK6) {
      const [k6Run] = await db
        .select({ summaryJson: k6PerformanceRuns.summaryJson })
        .from(k6PerformanceRuns)
        .where(
          and(
            eq(k6PerformanceRuns.runId, run.id),
            eq(k6PerformanceRuns.projectId, authContext.project.id),
            eq(k6PerformanceRuns.organizationId, authContext.organizationId),
          ),
        )
        .limit(1);
      if (k6Run?.summaryJson) k6SummaryJson = JSON.stringify(k6Run.summaryJson);
    }

    // Step 8: Build AI prompt

    const prompt = AIPromptBuilder.buildJobAnalyzePrompt({
      run: {
        id: run.id,
        status: run.status,
        durationMs: run.durationMs,
        startedAt: run.startedAt?.toISOString() || null,
        completedAt: run.completedAt?.toISOString() || null,
        // On Cloud, infrastructure text from a run without a report never reaches the AI provider.
        errorDetails: publicRunFailureReason(run.status, run.errorDetails, runHasReport(run.reportUrl)),
        logs: run.logs || null,
        testCount: null, // Not included in our select
      },
      job: jobData ? {
        id: jobData.id,
        name: jobData.name,
        type: jobData.jobType,
        scriptContent: undefined, // Script content not available on jobs table
      } : testRef,
      testReportHtml: testReportHtml || undefined,
      k6SummaryJson,
    });


    // Step 9: Generate streaming AI response
    // Reserve a credit atomically before the provider call; refunded if no content.
    const creditResult = await reserveAICredit(activeOrg.id, "ai_analyze");
    if (!creditResult.allowed) {
      return NextResponse.json(
        {
          success: false,
          reason: creditResult.status === 503 ? "billing_unavailable" : "ai_credits_exhausted",
          message: creditResult.reason,
          guidance: creditResult.status === 503
              ? "Billing is temporarily unavailable. Please try again shortly."
              : "Upgrade your plan for more AI credits or wait until your next billing cycle.",
          usage: {
            used: creditResult.used,
            limit: creditResult.limit,
          },
        },
        { status: creditResult.status ?? 429 }
      );
    }
    refundCredit = creditResult.refund;

    const aiResponse = await AIStreamingService.generateStreamingResponse({
      signal: request.signal,
      onNoContent: creditResult.refund,
      isReport: true,
      userId: session.user.id,
      orgId: activeOrg.id,
      tier: session.tier,
      prompt,
      maxTokens: 4000,
      temperature: 0.2,
      testType: isK6 ? "performance" : "browser",
    });

    // Step 10: Log audit event
    try {
      if (activeOrg) {
        await logAuditEvent({
          userId: session.user.id,
          organizationId: activeOrg.id,
          action: "ai_analyze",
          resource: "job_run",
          resourceId: runId,
          success: true,
          ipAddress: clientIp,
          metadata: {
            jobName: jobData?.name || testRef?.name || "Unknown",
            jobType: runType || "unknown",
            model: aiResponse.model,
          },
        });
      }
    } catch (trackingError) {
      console.error("[AI Analyze Job] Failed to log audit event:", trackingError);
    }

    // Step 11: Return streaming response
    return new NextResponse(aiResponse.stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-AI-Model": aiResponse.model,
        "X-Operation": "analyze-job",
      },
    });
  } catch (error) {
    await refundCredit?.();
    console.error("[AI Analyze Job] Streaming failed:", error);

    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    const isAuthError =
      error instanceof AuthError ||
      authErrorStatus(error) === 403 ||
      errorMessage.includes("Authentication") ||
      errorMessage.includes("Unauthorized");
    const isRateLimitError =
      isAiRateLimitError(error);

    if (isAuthError) {
      return NextResponse.json(
        authErrorStatus(error) === 403
          ? {
              success: false,
              reason: "forbidden",
              message: "You no longer have permission to use AI analysis in this project",
            }
          : {
              success: false,
              reason: "authentication_required",
              message: "Authentication required to use AI analyze feature",
              guidance: "Please log in and try again",
            },
        { status: authErrorStatus(error) }
      );
    }

    if (isRateLimitError) {
      return NextResponse.json(
        {
          success: false,
          reason: "rate_limited",
          message:
            "Too many AI analyze requests. Please wait before trying again.",
          guidance:
            "Rate limiting helps ensure fair usage and service availability",
        },
        { status: 429 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        reason: "generation_failed",
        message:
          "Failed to generate AI analysis. Please try again or check the run manually.",
      },
      { status: 500 }
    );
  }
}

// Health check endpoint
export async function GET() {
  // Unauthenticated: report config only, never call the provider or expose error detail.
  let configured = true;
  try {
    validateAIConfiguration();
  } catch {
    configured = false;
  }
  return NextResponse.json({ status: "ok", configured, service: "ai-analyze-job-api" });
}
