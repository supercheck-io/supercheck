/** @jest-environment node */

import { NextRequest } from "next/server";

import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
jest.mock("@/lib/deletion/org-state", () => {
  const overrides: Record<string, unknown> = {
    isOrgPendingDeletion: async () => false,
    isProjectDeleted: async () => false,
    isProjectOrgPending: async () => false,
    permissionDeniedResponse: async (_org: unknown, message: string) => Response.json({ error: message }, { status: 403 }),
    permissionDeniedResult: async (_org: unknown, message: string) => ({ success: false, error: message, message }),
  };
  return new Proxy({}, { get: (_t, key: string) => (key in overrides ? overrides[key] : jest.requireActual("@/lib/deletion/org-state")[key]) });
});

jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {
    constructor(message: string, readonly reason: string) { super(message); }
  },
  subscriptionService: {
    blockUntilSubscribed: jest.fn(async () => {}),
    requireValidPolarCustomer: jest.fn(async () => {}),
  },
}));


jest.mock("@/lib/auth-context", () => ({
  authErrorResponse: (error: Error) => Response.json({ error: error.message }, { status: 401 }),
  requireAuthContext: jest.fn(),
  authErrorStatus: jest.fn(() => 401),
  isAuthError: jest.fn((error: unknown) => error instanceof Error && error.message === "Authentication required"),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  checkSreEvidenceBriefRateLimit: jest.fn(),
}));
jest.mock("@/lib/sre/evidence-brief-orchestrator", () => ({
  runSreEvidenceBriefGeneration: jest.fn(),
}));
jest.mock("@/lib/sre/evidence-brief-generator", () => ({
  streamEvidenceBrief: jest.fn(),
}));

import { requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { checkSreEvidenceBriefRateLimit } from "@/lib/sre/sre-rate-limiter";
import { POST } from "./route";

const mockRequireProjectContext = requireAuthContext as jest.Mock;
const mockCheckPermissionWithContext = checkPermissionWithContext as jest.Mock;
const mockRateLimit = checkSreEvidenceBriefRateLimit as jest.Mock;

const incidentId = "018f0000-0000-7000-8000-000000000005";
const context = {
  userId: "018f0000-0000-7000-8000-000000000001",
  organizationId: "018f0000-0000-7000-8000-000000000002",
  project: { id: "018f0000-0000-7000-8000-000000000003" },
};

function request(origin = "https://app.supercheck.example") {
  return new NextRequest("https://app.supercheck.example/api/sre/evidence-brief/stream", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ incidentId }),
  });
}

describe("SRE evidence brief stream API", () => {
  beforeEach(() => {
    jest.mocked(subscriptionService.blockUntilSubscribed).mockReset().mockResolvedValue();
    jest.mocked(subscriptionService.requireValidPolarCustomer).mockReset().mockResolvedValue();
    jest.clearAllMocks();
    mockRequireProjectContext.mockResolvedValue(context);
    mockCheckPermissionWithContext.mockReturnValue(true);
    mockRateLimit.mockResolvedValue({ allowed: true });
  });

  it.each(["blockUntilSubscribed", "requireValidPolarCustomer"] as const)(
    "rejects direct model requests when %s denies access", async (guard) => {
      jest.mocked(subscriptionService[guard]).mockRejectedValue(
        new SubscriptionAccessDeniedError("Subscription required", "subscription_required"),
      );
      const response = await POST(new NextRequest("http://localhost/api/sre/evidence-brief/stream", {
        method: "POST", body: JSON.stringify({ incidentId: "018f0000-0000-7000-8000-000000000001" }),
      }));
      expect(response.status).toBe(402);
      expect(jest.requireMock("@/lib/sre/evidence-brief-orchestrator").runSreEvidenceBriefGeneration).not.toHaveBeenCalled();
      expect(await response.json()).toEqual(expect.objectContaining({ code: "subscription_required" }));
    },
  );

  it("rejects an explicit cross-origin request before auth or generation", async () => {
    const response = await POST(request("https://attacker.example"));

    expect(response.status).toBe(403);
    expect(mockRequireProjectContext).not.toHaveBeenCalled();
  });

  it("authenticates before reading the body and caps it afterwards", async () => {
    mockRequireProjectContext.mockRejectedValueOnce(new Error("Authentication required"));
    const anonymous = request();
    const text = jest.spyOn(anonymous, "text");
    const json = jest.spyOn(anonymous, "json");
    expect((await POST(anonymous)).status).toBe(401);
    expect(text).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();

    const huge = new NextRequest("https://app.supercheck.example/api/sre/evidence-brief/stream", {
      method: "POST",
      headers: { origin: "https://app.supercheck.example", "content-type": "application/json" },
      body: JSON.stringify({ incidentId, padding: "x".repeat(10_000) }),
    });
    expect((await POST(huge)).status).toBe(413);
    expect(mockRateLimit).not.toHaveBeenCalled();
  });

  it("requires both incident and investigation permissions", async () => {
    mockCheckPermissionWithContext
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mockRateLimit).not.toHaveBeenCalled();
    expect(mockCheckPermissionWithContext).toHaveBeenNthCalledWith(
      2,
      "sre_investigation",
      "investigate",
      expect.objectContaining({ userId: context.userId }),
    );
  });
  it("honors the deployment-wide SRE disable control before AI work", async () => {
    const previous = process.env.SRE_ENABLED;
    process.env.SRE_ENABLED = "false";
    try {
      const response = await POST(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "feature_disabled", enabledBy: "SRE_ENABLED" });
      expect(mockRateLimit).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.SRE_ENABLED;
      else process.env.SRE_ENABLED = previous;
    }
  });

  it("sends Retry-After with a rate-limited or unavailable limiter response", async () => {
    mockRateLimit.mockResolvedValueOnce({ allowed: false, resetTime: Date.now() + 30_000 });
    const limited = await POST(request());
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(29);
    expect(Number(limited.headers.get("Retry-After"))).toBeLessThanOrEqual(30);

    mockRateLimit.mockResolvedValueOnce({ allowed: false, unavailable: true });
    const unavailable = await POST(request());
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("Retry-After")).toBe("60");
  });

});
