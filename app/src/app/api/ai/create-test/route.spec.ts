/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/ai/ai-security", () => ({
  AISecurityService: { sanitizeTextOutput: (v: string) => v, sanitizeCodeInput: (v: string) => v },
  AuthService: { checkRateLimit: jest.fn() },
}));
jest.mock("@/lib/ai/ai-streaming-service", () => ({ AIStreamingService: { generateStreamingResponse: jest.fn() } }));
jest.mock("@/lib/ai/ai-prompts", () => ({ AIPromptBuilder: {} }));
jest.mock("@/lib/session", () => ({ getActiveOrganization: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ getClientIP: jest.fn(() => "127.0.0.1") }));
jest.mock("@/lib/rbac/middleware", () => ({
  requireAuth: jest.fn(async () => ({ user: { id: "user-1" } })),
  checkPermissionWithContext: jest.fn(() => true),
}));
jest.mock("@/lib/auth-context", () => ({ ...jest.requireActual("@/lib/auth-context"), requireAuthContext: jest.fn(async () => ({ userId: "user-1", organizationId: "org-1" })) }));
jest.mock("@/lib/services/usage-tracker", () => ({ usageTracker: { consumeAICredit: jest.fn(), refundAICredit: jest.fn() } }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: {
  blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn(),
} }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/ai/ai-provider", () => ({ validateAIConfiguration: jest.fn() }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));

import { GET, POST } from "./route";
import { validateAIConfiguration } from "@/lib/ai/ai-provider";
import { usageTracker } from "@/lib/services/usage-tracker";

const { getActiveOrganization } = jest.requireMock("@/lib/session") as { getActiveOrganization: jest.Mock };
const { AIStreamingService } = jest.requireMock("@/lib/ai/ai-streaming-service") as { AIStreamingService: { generateStreamingResponse: jest.Mock } };

const post = (body: object) => POST(new NextRequest("http://localhost/api/ai/create-test", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}));

describe("AI create-test input bounds", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getActiveOrganization.mockResolvedValue({ id: "org-1" });
  });

  it("rejects an oversized current script before any AI call or credit charge", async () => {
    const response = await post({ userRequest: "write a login test", testType: "playwright", currentScript: "x".repeat(50_001) });
    expect(response.status).toBe(400);
    expect(AIStreamingService.generateStreamingResponse).not.toHaveBeenCalled();
    expect(usageTracker.consumeAICredit).not.toHaveBeenCalled();
  });

  it("answers 400, not 500, for a non-string current script", async () => {
    const response = await post({ userRequest: "write a login test", testType: "playwright", currentScript: { a: 1 } });
    expect(response.status).toBe(400);
    expect(AIStreamingService.generateStreamingResponse).not.toHaveBeenCalled();
  });

  it("returns 403, not 401, for a permission AuthError", async () => {
    const { AuthError } = jest.requireActual("@/lib/auth-context") as typeof import("@/lib/auth-context");
    const { requireAuth } = jest.requireMock("@/lib/rbac/middleware") as { requireAuth: jest.Mock };
    requireAuth.mockRejectedValueOnce(new AuthError("CLI access revoked", 403));
    const response = await post({ userRequest: "write a login test", testType: "playwright" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: "forbidden", message: expect.stringContaining("permission") });
  });

  it("returns 403, not 500, to a member who lost access to the project", async () => {
    const { requireAuth } = jest.requireMock("@/lib/rbac/middleware") as { requireAuth: jest.Mock };
    requireAuth.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code: "PROJECT_ACCESS_DENIED" }));
    const response = await post({ userRequest: "write a login test", testType: "playwright" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: "forbidden" });
  });

  it("refuses a caller without test create permission before any AI call or credit charge", async () => {
    const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
    checkPermissionWithContext.mockReturnValueOnce(false);
    const response = await post({ userRequest: "write a login test", testType: "playwright" });
    expect(response.status).toBe(403);
    expect(checkPermissionWithContext).toHaveBeenCalledWith("test", "create", { userId: "user-1", organizationId: "org-1" });
    expect(AIStreamingService.generateStreamingResponse).not.toHaveBeenCalled();
    expect(usageTracker.consumeAICredit).not.toHaveBeenCalled();
  });

  it("refuses when the permission identity differs from the session that would be billed", async () => {
    const { requireAuthContext } = jest.requireMock("@/lib/auth-context") as { requireAuthContext: jest.Mock };
    requireAuthContext.mockResolvedValueOnce({ userId: "user-2", organizationId: "org-2" });
    const response = await post({ userRequest: "write a login test", testType: "playwright" });
    expect(response.status).toBe(403);
    expect(AIStreamingService.generateStreamingResponse).not.toHaveBeenCalled();
    expect(usageTracker.consumeAICredit).not.toHaveBeenCalled();
  });

  it("requires an active organization before any AI call or credit charge", async () => {
    getActiveOrganization.mockResolvedValue(null);
    const response = await post({ userRequest: "write a login test", testType: "playwright" });
    expect(response.status).toBe(400);
    expect(AIStreamingService.generateStreamingResponse).not.toHaveBeenCalled();
    expect(usageTracker.consumeAICredit).not.toHaveBeenCalled();
  });

  it("maps the capitalised rate-limit error from AuthService to 429", async () => {
    const { AuthService } = jest.requireMock("@/lib/ai/ai-security") as { AuthService: { checkRateLimit: jest.Mock } };
    AuthService.checkRateLimit.mockRejectedValueOnce(new Error("Rate limit exceeded. Please try again in 5 seconds."));
    const response = await post({ userRequest: "write a login test", testType: "playwright" });
    expect(response.status).toBe(429);
  });

  it("serves a static health check without calling the provider", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok" });
  });

  it("reports configured: false when the AI provider is not configured", async () => {
    (validateAIConfiguration as jest.Mock).mockImplementationOnce(() => { throw new Error("no key"); });
    expect(await (await GET()).json()).toMatchObject({ configured: false });
  });
});
