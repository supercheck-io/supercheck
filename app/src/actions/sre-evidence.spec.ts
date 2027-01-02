/** @jest-environment node */
// Permission denials ask whether the organization is pending deletion; these specs run without a database.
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
import { generateSreEvidenceBrief } from "./sre-evidence";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
import { runSreEvidenceBriefGeneration } from "@/lib/sre/evidence-brief-orchestrator";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

jest.mock("@/lib/project-context", () => ({ requireProjectContext: async () => ({
  userId: "user", organizationId: "org", project: { id: "project" },
}) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreEvidenceBriefRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/sre/evidence-brief-generator", () => ({ generateEvidenceBrief: jest.fn() }));
jest.mock("@/lib/sre/evidence-brief-orchestrator", () => ({ runSreEvidenceBriefGeneration: jest.fn() }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
  subscriptionService: {
    blockUntilSubscribed: jest.fn(async () => {}),
    requireValidPolarCustomer: jest.fn(async () => {}),
  },
}));
const input = { incidentId: "018f0000-0000-7000-8000-000000000001" };
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(checkPermissionWithContext).mockReturnValue(true);
  jest.mocked(subscriptionService.blockUntilSubscribed).mockReset().mockResolvedValue();
  jest.mocked(subscriptionService.requireValidPolarCustomer).mockReset().mockResolvedValue();
  jest.mocked(runSreEvidenceBriefGeneration).mockResolvedValue({ success: false, error: "No incident" });
});
it.each(["blockUntilSubscribed", "requireValidPolarCustomer"] as const)(
  "blocks direct evidence-generation actions when %s denies access", async (guard) => {
    jest.mocked(subscriptionService[guard]).mockRejectedValue(new SubscriptionAccessDeniedError("Subscription required", "subscription_required"));
    expect(await generateSreEvidenceBrief(input)).toEqual({ success: false, error: "Subscription required" });
    expect(runSreEvidenceBriefGeneration).not.toHaveBeenCalled();
  },
);
it("asks for a plan, not a trial, like the other AI features", async () => {
  expect(await generateSreEvidenceBrief(input)).toEqual({ success: false, error: "No incident" });
  expect(subscriptionService.blockUntilSubscribed).toHaveBeenCalledWith("org", { allowTrial: false });
  expect(subscriptionService.requireValidPolarCustomer).toHaveBeenCalledWith("org", { allowTrial: false });
  expect(runSreEvidenceBriefGeneration).toHaveBeenCalled();
});
it("checks permissions before subscription or model work", async () => {
  jest.mocked(checkPermissionWithContext).mockReturnValue(false);
  expect(await generateSreEvidenceBrief(input)).toEqual({ success: false, error: "Insufficient permissions to investigate this incident", message: "Insufficient permissions to investigate this incident" });
  expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
  expect(runSreEvidenceBriefGeneration).not.toHaveBeenCalled();
});
it("refuses when AI SRE is switched off for the deployment, before any other work", async () => {
  const previous = process.env.SRE_ENABLED;
  process.env.SRE_ENABLED = "false";
  try {
    expect(await generateSreEvidenceBrief(input)).toEqual({ success: false, error: "Copilot is disabled" });
    expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
    expect(runSreEvidenceBriefGeneration).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.SRE_ENABLED;
    else process.env.SRE_ENABLED = previous;
  }
});
