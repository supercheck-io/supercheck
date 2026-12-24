import { authErrorStatus, AuthError } from "@/lib/auth-context";
import { getClientIP } from "@/lib/session-security";
import { NextRequest, NextResponse } from "next/server";
import { AIStreamingService } from "@/lib/ai/ai-streaming-service";
import { AISecurityService, AuthService } from "@/lib/ai/ai-security";
import { isAiRateLimitError } from "@/lib/ai/ai-rate-limit-error";
import { validateAIConfiguration } from "@/lib/ai/ai-provider";
import { AIPromptBuilder } from "@/lib/ai/ai-prompts";
import { getActiveOrganization } from "@/lib/session";
import { reserveAICredit } from "@/lib/ai/ai-credit-reservation";
import { requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { headers } from "next/headers";
import { logAuditEvent } from "@/lib/audit-logger";
import { subscriptionService } from "@/lib/services/subscription-service";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

export async function POST(request: NextRequest) {
  let refundCredit: (() => Promise<void>) | undefined;
  try {
    // Step 1: Input validation and sanitization
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;

    // Validate required fields
    if (!body.userRequest || typeof body.userRequest !== "string") {
      return NextResponse.json(
        {
          success: false,
          reason: "invalid_request",
          message: "User request is required",
        },
        { status: 400 }
      );
    }

    if (!body.testType || typeof body.testType !== "string") {
      return NextResponse.json(
        {
          success: false,
          reason: "invalid_request",
          message: "Test type is required",
        },
        { status: 400 }
      );
    }

    const userRequest = body.userRequest.trim();
    const testType = body.testType;
    if (body.currentScript != null && typeof body.currentScript !== "string") {
      return NextResponse.json(
        {
          success: false,
          reason: "invalid_request",
          message: "Current script must be a string",
        },
        { status: 400 }
      );
    }
    const currentScript = body.currentScript ? body.currentScript.trim() : "";

    // Validate user request length
    if (userRequest.length < 10) {
      return NextResponse.json(
        {
          success: false,
          reason: "invalid_request",
          message:
            "Please provide a more detailed description (at least 10 characters)",
        },
        { status: 400 }
      );
    }

    if (userRequest.length > 2000) {
      return NextResponse.json(
        {
          success: false,
          reason: "invalid_request",
          message: "Description is too long (maximum 2000 characters)",
        },
        { status: 400 }
      );
    }

    if (currentScript.length > 50000) {
      return NextResponse.json(
        {
          success: false,
          reason: "invalid_request",
          message: "Current script is too long (maximum 50000 characters)",
        },
        { status: 400 }
      );
    }

    // Sanitize inputs using enhanced security service
    const sanitizedUserRequest =
      AISecurityService.sanitizeTextOutput(userRequest);
    const sanitizedCurrentScript = currentScript
      ? AISecurityService.sanitizeCodeInput(currentScript)
      : "";

    // Step 2: Rate limiting check (with user/org context)
    const headersList = await headers();
    const clientIp = getClientIP(headersList);

    // Security: Authentication is MANDATORY for AI Create
    // This prevents unauthenticated users from consuming AI resources
    const { requireAuth } = await import("@/lib/rbac/middleware");
    const authResult = await requireAuth();
    const userId = authResult.user.id;
    // Generated tests are for saving, so spending a credit needs create access in the active project.
    const authContext = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authContext.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("test", "create", authContext)) {
      return NextResponse.json(
        { success: false, reason: "forbidden", message: "You do not have permission to create tests." },
        { status: 403 },
      );
    }

    const activeOrg = await getActiveOrganization();
    if (!activeOrg) {
      return NextResponse.json(
        { success: false, reason: "organization_required", message: "Select an organization before using AI features." },
        { status: 400 },
      );
    }
    // Authorization, billing and the response must all be the same caller: a session plus someone else's
    // CLI token would otherwise check one identity's role and charge the other's organization.
    if (authContext.userId !== userId || authContext.organizationId !== activeOrg.id) {
      return NextResponse.json(
        { success: false, reason: "forbidden", message: "You do not have permission to create tests." },
        { status: 403 },
      );
    }
    const orgId = activeOrg?.id;
    const tier = (activeOrg as unknown as Record<string, unknown> | undefined)
      ?.tier as string | undefined;

    await AuthService.checkRateLimit({
      userId,
      orgId,
      ip: clientIp,
      tier,
    });

    // CRITICAL: Check subscription in cloud mode (billing enforcement)
    // This must happen BEFORE any AI calls to prevent unpaid usage
    if (activeOrg) {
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
            guidance:
              "Please subscribe to a plan at /billing to use AI Create",
          },
          { status: 402 }
        );
      }

    }



    // Step 3: Build AI create prompt
    const prompt = AIPromptBuilder.buildCreatePrompt({
      currentScript: sanitizedCurrentScript,
      testType,
      userRequest: sanitizedUserRequest,
    });

    // Step 4: Generate streaming AI response
    // Reserve a credit atomically before the provider call; refunded if no content.
    const creditResult = await reserveAICredit(activeOrg.id, "ai_create");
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
      userId, orgId, tier,
      prompt,
      maxTokens: 4000,
      temperature: 0.2, // Slightly higher temperature for creative code generation
      testType,
    });

    // Step 5: Log audit event (credit already consumed atomically above)
    try {
      if (activeOrg) {
        await logAuditEvent({
          userId,
          organizationId: activeOrg.id,
          action: "ai_create",
          resource: "test",
          success: true,
          ipAddress: clientIp,
          metadata: {
            testType,
            userRequestLength: sanitizedUserRequest.length,
            hasCurrentScript: !!sanitizedCurrentScript,
            model: aiResponse.model,
          },
        });
      }
    } catch (trackingError) {
      console.error("[AI Create] Failed to log audit event:", trackingError);
    }


    // Step 6: Return streaming response with appropriate headers
    return new NextResponse(aiResponse.stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-AI-Model": aiResponse.model,
        "X-Operation": "create",
      },
    });
  } catch (error) {
    await refundCredit?.();
    console.error("AI create streaming failed:", error);

    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    const isAuthError =
      error instanceof AuthError ||
      authErrorStatus(error) === 403 ||
      errorMessage.includes("Authentication") ||
      errorMessage.includes("Unauthorized");
    const isRateLimitError =
      isAiRateLimitError(error);
    const isSecurityError =
      errorMessage.includes("unsafe") || errorMessage.includes("security");

    if (isAuthError) {
      return NextResponse.json(
        authErrorStatus(error) === 403
          ? {
              success: false,
              reason: "forbidden",
              message: "You no longer have permission to use AI create in this project",
            }
          : {
              success: false,
              reason: "authentication_required",
              message: "Authentication required to use AI create feature",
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
            "Too many AI create requests. Please wait before trying again.",
          guidance:
            "Rate limiting helps ensure fair usage and service availability",
        },
        { status: 429 }
      );
    }

    if (isSecurityError) {
      return NextResponse.json(
        {
          success: false,
          reason: "security_violation",
          message: "Request blocked for security reasons",
          guidance: "Please ensure your request follows security guidelines",
        },
        { status: 400 }
      );
    }

    return NextResponse.json(
      {
        success: false,
        reason: "generation_failed",
        message: "Failed to generate test code. Please try again.",
        guidance: "If the problem persists, try simplifying your request.",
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
  return NextResponse.json({ status: "ok", configured, service: "ai-create-api" });
}
