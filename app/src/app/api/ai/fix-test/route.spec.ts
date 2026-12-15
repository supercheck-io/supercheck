/** @jest-environment node */

jest.mock("@/lib/auth-context", () => {
  class AuthError extends Error {
    readonly status: 401 | 403;
    constructor(message: string, status: 401 | 403 = 401) {
      super(message);
      this.name = "AuthError";
      this.status = status;
    }
  }
  return {
    AuthError,
    authErrorStatus: (error: unknown) =>
      error instanceof AuthError ? error.status : 401,
  };
});
jest.mock("@/lib/ai/ai-security", () => {
  return {
    AISecurityService: {
      validateInputs: jest.fn(),
      securelyFetchMarkdownReport: jest.fn(),
      sanitizeCodeOutput: jest.fn(),
      sanitizeTextOutput: jest.fn(),
    },
    AuthService: {
      validateUserAccess: jest.fn(),
      canAccessTestReport: jest.fn(),
      checkRateLimit: jest.fn(),
      trackTokenUsage: jest.fn(),
    },
  };
});
jest.mock("@/lib/ai/ai-service", () => ({
  AIFixService: { generateScriptFix: jest.fn() },
}));
jest.mock("@/lib/ai/ai-code-validator", () => ({
  AICodeValidator: { getInstance: jest.fn() },
  validateAICode: jest.fn(),
}));
jest.mock("@/lib/ai/ai-prompts", () => ({
  AIPromptBuilder: {
    buildMarkdownContextPrompt: jest.fn(() => "markdown prompt"),
    buildBasicFixPrompt: jest.fn(() => "basic prompt"),
    generateGuidanceMessage: jest.fn(() => "Manual investigation required"),
  },
}));
jest.mock("@/lib/ai/ai-classifier", () => ({
  PlaywrightMarkdownParser: { parseMarkdownForErrors: jest.fn() },
  AIFixDecisionEngine: { shouldAttemptMarkdownFix: jest.fn() },
  FailureCategory: {
    SELECTOR_ISSUES: "selector_issues",
    TIMING_PROBLEMS: "timing_problems",
    ASSERTION_FAILURES: "assertion_failures",
    NAVIGATION_ERRORS: "navigation_errors",
    AUTHENTICATION_FAILURES: "authentication_failures",
    PERMISSION_DENIED: "permission_denied",
    INFRASTRUCTURE_DOWN: "infrastructure_down",
    DATA_ISSUES: "data_issues",
    NETWORK_ISSUES: "network_issues",
    RESOURCE_CONSTRAINTS: "resource_constraints",
    UNKNOWN: "unknown",
  },
}));
jest.mock("@/lib/ai/ai-provider", () => ({
  validateAIConfiguration: jest.fn(),
}));
jest.mock("@/lib/ai/run-artifact", () => ({
  resolveRunArtifact: jest.fn(),
}));
jest.mock("@/lib/ai/ai-credit-reservation", () => ({
  reserveAICredit: jest.fn(),
}));
jest.mock("@/lib/html-report-parser", () => ({
  HTMLReportParser: {
    parseHTMLReport: jest.fn(),
    convertErrorsToMarkdownFormat: jest.fn(),
  },
}));
jest.mock("@/lib/session", () => ({ getActiveOrganization: jest.fn() }));
jest.mock("@/lib/session-security", () => ({
  getClientIP: jest.fn(() => "127.0.0.1"),
}));
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: {
    blockUntilSubscribed: jest.fn(),
    requireValidPolarCustomer: jest.fn(),
  },
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/security/same-origin", () => ({
  requireSessionSameOrigin: jest.fn(() => null),
}));
jest.mock("next/headers", () => ({
  headers: jest.fn(async () => new Headers()),
}));
jest.mock("@aws-sdk/client-s3", () => {
  const send = jest.fn(async () => ({}));
  return {
    S3Client: jest.fn(() => ({ send })),
    ListObjectsV2Command: jest.fn((input) => ({ input })),
    GetObjectCommand: jest.fn((input) => ({ input })),
    __send: send,
  };
});

import { NextRequest } from "next/server";
import { POST } from "./route";

const { AuthError } = jest.requireMock("@/lib/auth-context") as {
  AuthError: new (message: string, status?: 401 | 403) => Error;
};
const security = jest.requireMock("@/lib/ai/ai-security") as {
  AISecurityService: {
    validateInputs: jest.Mock;
    securelyFetchMarkdownReport: jest.Mock;
    sanitizeCodeOutput: jest.Mock;
    sanitizeTextOutput: jest.Mock;
  };
  AuthService: {
    validateUserAccess: jest.Mock;
    canAccessTestReport: jest.Mock;
    checkRateLimit: jest.Mock;
    trackTokenUsage: jest.Mock;
  };
};
const { AIFixService } = jest.requireMock("@/lib/ai/ai-service") as {
  AIFixService: { generateScriptFix: jest.Mock };
};
const { PlaywrightMarkdownParser, AIFixDecisionEngine } = jest.requireMock(
  "@/lib/ai/ai-classifier",
) as {
  PlaywrightMarkdownParser: { parseMarkdownForErrors: jest.Mock };
  AIFixDecisionEngine: { shouldAttemptMarkdownFix: jest.Mock };
};
const { resolveRunArtifact } = jest.requireMock("@/lib/ai/run-artifact") as {
  resolveRunArtifact: jest.Mock;
};
const { reserveAICredit } = jest.requireMock("@/lib/ai/ai-credit-reservation") as {
  reserveAICredit: jest.Mock;
};
const { getActiveOrganization } = jest.requireMock("@/lib/session") as {
  getActiveOrganization: jest.Mock;
};
const { subscriptionService } = jest.requireMock(
  "@/lib/services/subscription-service",
) as {
  subscriptionService: {
    blockUntilSubscribed: jest.Mock;
    requireValidPolarCustomer: jest.Mock;
  };
};
const { logAuditEvent } = jest.requireMock("@/lib/audit-logger") as {
  logAuditEvent: jest.Mock;
};
const { __send: s3Send } = jest.requireMock("@aws-sdk/client-s3") as {
  __send: jest.Mock;
};

const body = {
  testId: "test-1",
  testType: "browser",
  failedScript: "test('x', async () => {})",
};
const request = (payload: unknown = body) =>
  new NextRequest("http://localhost/api/ai/fix-test", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json" },
  });

const aiResponse = {
  fixedScript: "test('x', async ({ page }) => { await page.goto('/'); })",
  explanation: "Added navigation",
  aiConfidence: 0.93,
  usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
  model: "test-model",
  duration: 250,
};

describe("POST /api/ai/fix-test", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    security.AISecurityService.validateInputs.mockImplementation(
      (input: typeof body) => input,
    );
    security.AuthService.validateUserAccess.mockResolvedValue({
      user: { id: "user-1", organizationId: "org-1" },
      tier: "paid",
    });
    security.AuthService.canAccessTestReport.mockResolvedValue(true);
    security.AuthService.checkRateLimit.mockResolvedValue({ allowed: true });
    security.AuthService.trackTokenUsage.mockResolvedValue({ allowed: true });
    security.AISecurityService.sanitizeCodeOutput.mockImplementation(
      (code: string) => code,
    );
    security.AISecurityService.sanitizeTextOutput.mockImplementation(
      (text: string) => text,
    );
    security.AISecurityService.securelyFetchMarkdownReport.mockResolvedValue(
      "# Error\nTimed out waiting for selector",
    );
    PlaywrightMarkdownParser.parseMarkdownForErrors.mockReturnValue([
      {
        message: "Timed out waiting for selector",
        location: "line 3",
        classification: {
          category: "timing_problems",
          confidence: 0.9,
          aiFixable: true,
          keywords: ["timeout"],
          patterns: [],
          severity: "medium",
        },
      },
    ]);
    AIFixDecisionEngine.shouldAttemptMarkdownFix.mockReturnValue({
      shouldAttemptFix: true,
      confidence: 0.8,
      reasoning: "fixable",
      recommendedAction: "fix",
    });
    getActiveOrganization.mockResolvedValue({ id: "org-1" });
    subscriptionService.blockUntilSubscribed.mockResolvedValue(undefined);
    subscriptionService.requireValidPolarCustomer.mockResolvedValue(undefined);
    resolveRunArtifact.mockResolvedValue({
      artifactId: "artifact-1",
      jobId: "job-1",
    });
    s3Send.mockResolvedValue({
      Contents: [{ Key: "artifact-1/report/data/report.md" }],
    });
    reserveAICredit.mockResolvedValue({ allowed: true, refund: jest.fn() });
    AIFixService.generateScriptFix.mockResolvedValue(aiResponse);
    logAuditEvent.mockResolvedValue(undefined);
  });

  it("rejects an invalid request body before authentication, credit or AI use", async () => {
    security.AISecurityService.validateInputs.mockImplementation(() => {
      throw new Error("Invalid failedScript parameter");
    });

    const response = await POST(request({ testType: "browser" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      reason: "invalid_request",
      message: "Invalid request body",
    });
    expect(security.AuthService.validateUserAccess).not.toHaveBeenCalled();
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("returns 401 for an unauthenticated caller without spending credit or calling AI", async () => {
    security.AuthService.validateUserAccess.mockRejectedValue(
      new Error("Authentication required"),
    );

    const response = await POST(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      success: false,
      reason: "authentication_required",
      message: "Authentication required to use AI fix feature",
      guidance: "Please log in and try again",
    });
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("returns 403 for an authenticated caller without project access", async () => {
    security.AuthService.validateUserAccess.mockRejectedValue(
      new AuthError("Forbidden", 403),
    );

    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      success: false,
      reason: "forbidden",
      message: "You no longer have permission to use AI fix in this project",
    });
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("returns 404 when the caller cannot access the test report", async () => {
    security.AuthService.canAccessTestReport.mockResolvedValue(false);

    const response = await POST(request());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Test report not found" });
    expect(security.AuthService.checkRateLimit).not.toHaveBeenCalled();
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("returns 402 when billing blocks the organization", async () => {
    subscriptionService.blockUntilSubscribed.mockRejectedValue(
      new Error("Subscription required"),
    );

    const response = await POST(request());
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({
      success: false,
      reason: "subscription_required",
      message: "Subscription required",
      guidance: "Please subscribe to a plan at /billing to use AI Fix",
    });
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("returns 429 when the AI rate limit rejects the request", async () => {
    security.AuthService.checkRateLimit.mockRejectedValue(
      new Error("Rate limit exceeded. Please try again in 60 seconds."),
    );

    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      success: false,
      reason: "rate_limited",
    });
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("returns 400 without charging when no report exists", async () => {
    s3Send.mockResolvedValue({});

    const response = await POST(request());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      reason: "report_not_available",
      guidance: "Manual investigation required",
    });
    expect(reserveAICredit).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).not.toHaveBeenCalled();
  });

  it("bills the organization checked for report access even if the session's active org changes meanwhile", async () => {
    getActiveOrganization.mockResolvedValue({ id: "org-other" });
    await POST(request({ testType: "browser" }));
    expect(subscriptionService.blockUntilSubscribed).toHaveBeenCalledWith("org-1");
    expect(reserveAICredit).toHaveBeenCalledWith("org-1", "ai_fix");
    expect(reserveAICredit).not.toHaveBeenCalledWith("org-other", expect.anything());
  });

  it("generates a fix, charges one credit and reports metrics", async () => {
    const refund = jest.fn();
    reserveAICredit.mockResolvedValue({ allowed: true, refund });

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      fixedScript: aiResponse.fixedScript,
      explanation: aiResponse.explanation,
      confidence: 0.93,
      contextSource: "markdown",
      aiMetrics: {
        model: "test-model",
        duration: 250,
        tokensUsed: 150,
        promptTokens: 100,
        completionTokens: 50,
      },
      errorAnalysis: {
        totalErrors: 1,
        fixableErrors: 1,
        topIssues: ["timing_problems"],
      },
    });
    expect(reserveAICredit).toHaveBeenCalledTimes(1);
    expect(reserveAICredit).toHaveBeenCalledWith("org-1", "ai_fix");
    expect(refund).not.toHaveBeenCalled();
    expect(AIFixService.generateScriptFix).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "markdown prompt",
        testType: "browser",
      }),
    );
    expect(security.AuthService.trackTokenUsage).toHaveBeenCalledWith(
      "org-1",
      150,
      "paid",
    );
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ai_fix",
        organizationId: "org-1",
        resourceId: "test-1",
        success: true,
      }),
    );
  });

  it("returns a generic 500 and refunds the credit when generation fails", async () => {
    const refund = jest.fn();
    reserveAICredit.mockResolvedValue({ allowed: true, refund });
    AIFixService.generateScriptFix.mockRejectedValue(
      new Error("provider returned an internal stack trace"),
    );
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await POST(request());
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        success: false,
        reason: "generation_failed",
        message: "Failed to generate AI fix. Please try manual investigation.",
        guidance: "Manual investigation required",
      });
      expect(refund).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
