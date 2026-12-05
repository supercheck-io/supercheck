jest.mock("@/lib/deletion/org-state");
jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: jest.fn(),
  isAuthError: jest.fn(() => false),
}));

const mockImpersonationState = jest.fn(async (): Promise<string> => "none");
jest.mock("@/lib/rbac/middleware", () => ({
  getUserOrgRole: jest.fn(),
  getImpersonationState: () => mockImpersonationState(),
}));

jest.mock("@/lib/rbac/permissions", () => ({
  Role: {
    ORG_ADMIN: "org_admin",
    ORG_OWNER: "org_owner",
  },
}));

jest.mock("@/lib/services/billing-settings.service", () => ({
  billingSettingsService: {
    getSettings: jest.fn(),
    updateSettings: jest.fn(),
    getEffectiveSpendingLimit: jest.fn().mockResolvedValue({ source: "plan_default", enabled: true, limitCents: 7000, hardStop: true, planDefaultCents: 7000 }),
  },
}));

jest.mock("@/lib/audit-log", () => ({
  auditBillingSettingsChange: jest.fn(() => Promise.resolve()),
}));

import { PATCH } from "./route";
import { requireUserAuthContext } from "@/lib/auth-context";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { billingSettingsService } from "@/lib/services/billing-settings.service";
import { NextRequest } from "next/server";
import { BillingSettingsValidationError } from "@/lib/billing-errors";

function settingsRequest(body: string, origin = "http://localhost:3000") {
  const request = new NextRequest("http://localhost:3000/api/billing/settings", {
    method: "PATCH",
    headers: { origin, "content-type": "application/json" },
    body,
  });
  // JSDOM's Request body reader differs from the Node route runtime.
  request.json = async () => JSON.parse(body);
  return request;
}

describe("PATCH /api/billing/settings", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireUserAuthContext as jest.Mock).mockResolvedValue({
      userId: "user_123",
      organizationId: "org_123",
    });
    (getUserOrgRole as jest.Mock).mockResolvedValue("org_owner");
    (billingSettingsService.getSettings as jest.Mock).mockResolvedValue({
      monthlySpendingLimitDollars: null,
      enableSpendingLimit: false,
    });
    (billingSettingsService.updateSettings as jest.Mock).mockResolvedValue({ enableSpendingLimit: true });
  });

  it.each([0.001, 21474836.48])(
    "rejects an unrepresentable dollar limit: %s",
    async (amount) => {
      const response = await PATCH(settingsRequest(JSON.stringify({
          monthlySpendingLimitDollars: amount,
          enableSpendingLimit: true,
        })));
      expect(response.status).toBe(400);
      expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
    },
  );

  it("refuses changes while a super admin impersonates the owner", async () => {
    mockImpersonationState.mockResolvedValueOnce("impersonated");
    const response = await PATCH(settingsRequest(JSON.stringify({ enableSpendingLimit: false })));
    expect(response.status).toBe(403);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("returns a retryable 503, not an impersonation error, when the session lookup fails", async () => {
    mockImpersonationState.mockResolvedValueOnce("unknown");
    const response = await PATCH(settingsRequest(JSON.stringify({ enableSpendingLimit: false })));
    expect(response.status).toBe(503);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("normalizes and de-duplicates notification recipients", async () => {
    const response = await PATCH(settingsRequest(JSON.stringify({
      notificationEmails: [" Ops@Example.com ", "ops@example.com", "billing@example.com"],
    })));
    expect(response.status).toBe(200);
    expect(billingSettingsService.updateSettings).toHaveBeenCalledWith("org_123", {
      notificationEmails: ["ops@example.com", "billing@example.com"],
    });
  });

  it("rejects more than ten notification recipients", async () => {
    const response = await PATCH(settingsRequest(JSON.stringify({
      notificationEmails: Array.from({ length: 11 }, (_, i) => `user${i}@example.com`),
    })));
    expect(response.status).toBe(400);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("rejects unknown fields instead of saving an empty change", async () => {
    const response = await PATCH(settingsRequest(JSON.stringify({ spendingLimitSource: "custom", monthlySpendingLimitCents: 1 })));
    expect(response.status).toBe(400);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON as a client error", async () => {
    const response = await PATCH(settingsRequest("{invalid"));
    expect(response.status).toBe(400);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("rejects a stale organization before reading or changing settings", async () => {
    const response = await PATCH(settingsRequest(JSON.stringify({
      organizationId: "019a0000-0000-7000-8000-000000000001",
      enableSpendingLimit: false,
    })));
    expect(response.status).toBe(409);
    expect(billingSettingsService.getSettings).not.toHaveBeenCalled();
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("allows the owner to save controls for the displayed organization", async () => {
    const organizationId = "019a0000-0000-7000-8000-000000000001";
    (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "user_123", organizationId });
    const response = await PATCH(settingsRequest(JSON.stringify({
      organizationId, enableSpendingLimit: true,
      monthlySpendingLimitDollars: 12.34, hardStopOnLimit: true,
    })));
    expect(response.status).toBe(200);
    expect(billingSettingsService.updateSettings).toHaveBeenCalledWith(organizationId, {
      enableSpendingLimit: true, monthlySpendingLimitCents: 1234, hardStopOnLimit: true,
    });
  });

  it.each([
    { enableSpendingLimit: false },
    { monthlySpendingLimitDollars: 5 },
    { hardStopOnLimit: false },
    { resetSpendingLimitToPlanDefault: true },
  ])("denies an admin changing spending caps (%j)", async (body) => {
    (getUserOrgRole as jest.Mock).mockResolvedValue("org_admin");
    const response = await PATCH(settingsRequest(JSON.stringify(body)));
    expect(response.status).toBe(403);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("still lets an admin change usage alerts", async () => {
    (getUserOrgRole as jest.Mock).mockResolvedValue("org_admin");
    const response = await PATCH(settingsRequest(JSON.stringify({ notifyAt80Percent: false })));
    expect(response.status).toBe(200);
    expect(billingSettingsService.updateSettings).toHaveBeenCalledWith("org_123", { notifyAt80Percent: false });
  });

  it("denies a project member permission to modify billing controls", async () => {
    (getUserOrgRole as jest.Mock).mockResolvedValue("project_editor");
    const response = await PATCH(settingsRequest(JSON.stringify({ enableSpendingLimit: false })));
    expect(response.status).toBe(403);
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("rejects enabled spending limits without a positive cap", async () => {
    const response = await PATCH(settingsRequest(JSON.stringify({
        enableSpendingLimit: true,
        monthlySpendingLimitDollars: null,
        hardStopOnLimit: true,
      })));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        error:
          "A positive monthly spending limit is required when spending limits are enabled",
      }),
    );
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("rejects a cross-origin billing change before authentication", async () => {
    const response = await PATCH(
      settingsRequest(JSON.stringify({ enableSpendingLimit: false }), "https://attacker.example"),
    );
    expect(response.status).toBe(403);
    expect(requireUserAuthContext).not.toHaveBeenCalled();
    expect(billingSettingsService.updateSettings).not.toHaveBeenCalled();
  });

  it("returns a client error when a concurrent partial save invalidates the cap", async () => {
    (billingSettingsService.updateSettings as jest.Mock).mockRejectedValueOnce(
      new BillingSettingsValidationError("A positive monthly spending limit is required when spending limits are enabled"),
    );
    const response = await PATCH(settingsRequest(JSON.stringify({ notifyAt50Percent: true })));
    expect(response.status).toBe(400);
  });
});
