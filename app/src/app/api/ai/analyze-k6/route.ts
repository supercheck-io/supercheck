import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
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
import { getS3FileContent } from "@/lib/s3-proxy";
import { requireAuthContext, authErrorStatus, AuthError } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { db } from "@/utils/db";
import { runs, projects } from "@/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

// Interface for K6 run metrics
interface K6RunMetrics {
  p95ResponseTimeMs?: number | null;
  p99ResponseTimeMs?: number | null;
  avgResponseTimeMs?: number | null;
  totalRequests?: number | null;
  failedRequests?: number | null;
  vusMax?: number | null;
}

interface K6RunData {
  runId: string;
  status?: string;
  startedAt?: string;
  durationMs?: number | null;
  requestRate?: number | null;
  metrics: K6RunMetrics;
  reportS3Url?: string | null;
  jobName?: string;
}

interface AnalyzeK6Request {
  baselineRun: K6RunData;
  compareRun: K6RunData;
}

// Validate request body
function validateRequest(body: Record<string, unknown>): AnalyzeK6Request {
  if (!body.baselineRun || typeof body.baselineRun !== "object") {
    throw new Error("Invalid baselineRun parameter");
  }
  if (!body.compareRun || typeof body.compareRun !== "object") {
    throw new Error("Invalid compareRun parameter");
  }

  const baselineRun = body.baselineRun as K6RunData;
  const compareRun = body.compareRun as K6RunData;

  if (!baselineRun.runId || typeof baselineRun.runId !== "string") {
    throw new Error("Invalid baselineRun.runId parameter");
  }
  if (!baselineRun.metrics || typeof baselineRun.metrics !== "object") {
    throw new Error("Invalid baselineRun.metrics parameter");
  }
  if (!compareRun.runId || typeof compareRun.runId !== "string") {
    throw new Error("Invalid compareRun.runId parameter");
  }
  if (!compareRun.metrics || typeof compareRun.metrics !== "object") {
    throw new Error("Invalid compareRun.metrics parameter");
  }
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidPattern.test(baselineRun.runId) || !uuidPattern.test(compareRun.runId)) {
    throw new Error("Invalid runId format");
  }

  // Optional string validation
  if (baselineRun.jobName && typeof baselineRun.jobName !== "string") {
    delete baselineRun.jobName;
  }

  return { baselineRun, compareRun };
}

// Fetch k6 HTML report content
async function getK6ReportContent(runId: string): Promise<string | null> {
  try {
    const testBucketName =
      process.env.S3_TEST_BUCKET_NAME || "playwright-test-artifacts";
    const reportPath = `${runId}/report/index.html`;
    return await getS3FileContent(testBucketName, reportPath);
  } catch (error) {
    console.error("[AI Analyze k6] Error fetching report for run %s:", runId, error);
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
    const { baselineRun, compareRun } = input;

    // Step 2: Authentication and authorization
    // Validate access to BOTH runs to prevent horizontal privilege escalation
    const [session] = await Promise.all([
      AuthService.validateUserAccess(request, baselineRun.runId),
      AuthService.validateUserAccess(request, compareRun.runId),
    ]);
    const authContext = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authContext.isCliAuth);
    if (originError) return originError;

    // Spends AI credits and sends run data to the model, so it needs the same level as AI fix (update), not view.
    if (!checkPermissionWithContext("test", "update", authContext)) {
      return NextResponse.json(
        { success: false, reason: "forbidden", message: "You do not have permission to use AI analysis in this project" },
        { status: 403 },
      );
    }
    const requestedRunIds = [...new Set([baselineRun.runId, compareRun.runId])];
    const ownedRuns = await db
      .select({ id: runs.id, projectId: runs.projectId, organizationId: projects.organizationId })
      .from(runs)
      .innerJoin(projects, eq(runs.projectId, projects.id))
      .where(and(
        inArray(runs.id, requestedRunIds),
        eq(runs.projectId, authContext.project.id),
        eq(projects.organizationId, authContext.organizationId),
        liveRunOfLiveJob(runs.jobId),
      ));
    if (ownedRuns.length !== requestedRunIds.length || ownedRuns.some(
      (run) => run.projectId !== authContext.project.id ||
        run.organizationId !== authContext.organizationId
    )) {
      return NextResponse.json(
        { success: false, message: "Run not found" },
        { status: 404 },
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

    // Step 3.5: CRITICAL - Check subscription and AI credits in cloud mode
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
      // Import subscription service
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

    // Reserve before the S3 report reads so denied requests skip them.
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

    // Step 4: Fetch K6 HTML reports for both runs (optional, for enhanced analysis)
    const [baselineReport, compareReport] = await Promise.all([
      getK6ReportContent(baselineRun.runId),
      getK6ReportContent(compareRun.runId),
    ]);

    // Step 5: Build AI prompt for K6 comparison analysis
    const prompt = AIPromptBuilder.buildK6AnalyzePrompt({
      baselineRun,
      compareRun,
      baselineReportHtml: baselineReport || undefined,
      compareReportHtml: compareReport || undefined,
    });

    // Step 6: Generate streaming AI response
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
      testType: "performance",
    });

    // Step 7: Log audit event (credit already consumed atomically above)
    try {
      if (activeOrg) {
        await logAuditEvent({
          userId: session.user.id,
          organizationId: activeOrg.id,
          action: "ai_analyze",
          resource: "k6_run_comparison",
          resourceId: `${baselineRun.runId}:${compareRun.runId}`,
          success: true,
          ipAddress: clientIp,
          metadata: {
            baselineRunId: baselineRun.runId,
            compareRunId: compareRun.runId,
            model: aiResponse.model,
          },
        });
      }
    } catch (trackingError) {
      console.error("[AI Analyze K6] Failed to log audit event:", trackingError);
    }


    // Step 8: Return streaming response with appropriate headers
    return new NextResponse(aiResponse.stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-AI-Model": aiResponse.model,
        "X-Operation": "analyze-k6",
      },
    });
  } catch (error) {
    await refundCredit?.();
    console.error("[AI Analyze k6] Streaming failed:", error);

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
          "Failed to generate AI analysis. Please try again or check the comparison manually.",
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
  return NextResponse.json({ status: "ok", configured, service: "ai-analyze-k6-api" });
}
