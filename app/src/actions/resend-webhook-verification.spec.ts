jest.mock("@/utils/db", () => ({ db: {
  query: { statusPageSubscribers: { findFirst: jest.fn() }, statusPages: { findFirst: jest.fn() } },
  update: jest.fn(),
} }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn(), getImpersonationState: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/email-service", () => ({ EmailService: jest.fn() }));
jest.mock("@/lib/email-renderer", () => ({ renderStatusPageVerificationEmail: jest.fn() }));
jest.mock("@/lib/incident-notifications/webhook-verification", () => ({ sendWebhookChallenge: jest.fn() }));
import { db } from "@/utils/db";
import { requireProjectContext } from "@/lib/project-context";
import { logAuditEvent } from "@/lib/audit-logger";
import { requirePermissions, getImpersonationState } from "@/lib/rbac/middleware";
import { sendWebhookChallenge } from "@/lib/incident-notifications/webhook-verification";
import { encryptWebhookSecret, resolveWebhookSecret } from "@/lib/subscriber-tokens";
import { resendWebhookVerification } from "./get-status-page-subscribers";

const id = "550e8400-e29b-41d4-a716-446655440000";
// The secret an anonymous resubmit of the pending endpoint was handed.
const anonymousSecret = "a".repeat(64);

describe("admin resend of webhook verification", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireProjectContext as jest.Mock).mockResolvedValue({ organizationId: "org", project: { id: "project" } });
    (requirePermissions as jest.Mock).mockResolvedValue({ userId: "u1" });
    (getImpersonationState as jest.Mock).mockResolvedValue("none");
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
      id, statusPageId: "page", endpoint: "https://hooks.example.com/in", verifiedAt: null,
      webhookSecretEncrypted: encryptWebhookSecret(anonymousSecret),
    });
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: "page" });
    (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: true });
  });

  it("replaces the secret an anonymous resubmit learned in the verifying write, and shows the new one only to the admin", async () => {
    const result = await resendWebhookVerification(id);
    expect(result).toMatchObject({ success: true });
    const stored = (sendWebhookChallenge as jest.Mock).mock.calls[0][0].webhookSecretEncrypted;
    expect(resolveWebhookSecret({ webhookSecretEncrypted: stored })).toBe(result.webhookSecret);
    expect(result.webhookSecret).not.toBe(anonymousSecret);
    expect((sendWebhookChallenge as jest.Mock).mock.calls[0][0].cooldownMs).toBe(60_000); // repeated clicks cannot flood the endpoint
    expect(db.update).not.toHaveBeenCalled(); // no second write that could fail after verification
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "webhook_secret_rotated",
      metadata: expect.objectContaining({ reason: "verified_by_admin_resend" }),
    }));
    expect(JSON.stringify((logAuditEvent as jest.Mock).mock.calls)).not.toContain(result.webhookSecret as string);
  });

  it.each(["impersonated", "unknown"])("refuses to verify while the impersonation state is %s", async (state) => {
    (getImpersonationState as jest.Mock).mockResolvedValue(state);
    const result = await resendWebhookVerification(id);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("webhookSecret");
    expect(sendWebhookChallenge).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "webhook_verify_impersonation_blocked",
      success: false,
      metadata: expect.objectContaining({ reason: state === "unknown" ? "impersonation_state_unknown" : "impersonated_session" }),
    }));
  });

  it("does not audit or reveal a secret when the endpoint does not verify", async () => {
    (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: false, error: "timeout" });
    const result = await resendWebhookVerification(id);
    expect(result).toEqual({ success: false, message: "Verification failed: timeout" });
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});
