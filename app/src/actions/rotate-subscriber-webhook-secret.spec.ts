jest.mock("@/utils/db", () => ({ db: {
  query: { statusPageSubscribers: { findFirst: jest.fn() }, statusPages: { findFirst: jest.fn() } },
  update: jest.fn(),
} }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn(), getImpersonationState: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/email-service", () => ({ EmailService: jest.fn() }));
jest.mock("@/lib/incident-notifications/webhook-verification", () => ({ sendWebhookChallenge: jest.fn() }));
jest.mock("@/lib/email-renderer", () => ({ renderStatusPageVerificationEmail: jest.fn() }));
import { db } from "@/utils/db";
import { requireProjectContext } from "@/lib/project-context";
import { logAuditEvent } from "@/lib/audit-logger";
import { requirePermissions, getImpersonationState } from "@/lib/rbac/middleware";
import { sendWebhookChallenge } from "@/lib/incident-notifications/webhook-verification";
import { encryptWebhookSecret } from "@/lib/subscriber-tokens";
import { rotateSubscriberWebhookSecret } from "./get-status-page-subscribers";
const id = "550e8400-e29b-41d4-a716-446655440000";
describe("webhook secret rotation", () => {
  const returning = jest.fn();
  const set = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    (requireProjectContext as jest.Mock).mockResolvedValue({ organizationId: "org", project: { id: "project" } });
    (requirePermissions as jest.Mock).mockResolvedValue({ userId: "u1" });
    (getImpersonationState as jest.Mock).mockResolvedValue("none");
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({ id, statusPageId: "page", endpoint: "https://hooks.example.com/in", verifiedAt: new Date(), quarantinedAt: null, updatedAt: new Date(0), webhookSecretEncrypted: encryptWebhookSecret("old-secret") });
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: "page" });
    returning.mockResolvedValue([{ id }]);
    set.mockReturnValue({ where: jest.fn().mockReturnValue({ returning }) });
    (db.update as jest.Mock).mockReturnValue({ set });
    (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: true });
  });
  it("sends the new secret to the endpoint in a challenge, stores it only there, and shows the admin the same value", async () => {
    const result = await rotateSubscriberWebhookSecret(id);
    expect(result.success).toBe(true);
    expect(result.webhookSecret).toMatch(/^[a-f0-9]{64}$/);
    expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({
      subscriberId: id, rotate: true, webhookSecret: result.webhookSecret, currentSecret: "old-secret",
    }));
    expect(db.update).not.toHaveBeenCalled(); // the secret is written only by the challenge's activation
    expect(requirePermissions).toHaveBeenCalledWith({ status_page: ["update"] }, { organizationId: "org", projectId: "project" });
  });
  it("leaves the old secret and reveals nothing when the endpoint does not confirm the challenge", async () => {
    (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: false, error: "Connection refused" });
    const result = await rotateSubscriberWebhookSecret(id);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("webhookSecret");
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: "webhook_secret_rotated" }));
  });
  it("refuses to rotate a pending or quarantined row", async () => {
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({ id, statusPageId: "page", endpoint: "https://hooks.example.com/in", verifiedAt: null });
    expect(await rotateSubscriberWebhookSecret(id)).toMatchObject({ success: false });
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({ id, statusPageId: "page", endpoint: "https://hooks.example.com/in", verifiedAt: new Date(), quarantinedAt: new Date() });
    expect(await rotateSubscriberWebhookSecret(id)).toMatchObject({ success: false });
    expect(sendWebhookChallenge).not.toHaveBeenCalled();
  });
  it("audits a rotation without logging the secret", async () => {
    const result = await rotateSubscriberWebhookSecret(id);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "webhook_secret_rotated", userId: "u1", success: true }));
    expect(JSON.stringify((logAuditEvent as jest.Mock).mock.calls)).not.toContain(result.webhookSecret as string);
    expect((logAuditEvent as jest.Mock).mock.calls[0][0].metadata).not.toHaveProperty("webhookSecret");
  });
  it("refuses to mint a secret while impersonating and audits the attempt", async () => {
    (getImpersonationState as jest.Mock).mockResolvedValue("impersonated");
    const result = await rotateSubscriberWebhookSecret(id);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("webhookSecret");
    expect(db.update).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "webhook_secret_rotate_impersonation_blocked", success: false }));
  });
  it("refuses with a retryable message and its own audit reason when the impersonation lookup fails", async () => {
    (getImpersonationState as jest.Mock).mockResolvedValue("unknown");
    const result = await rotateSubscriberWebhookSecret(id);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/try again/i);
    expect(result.message).not.toMatch(/impersonating/i);
    expect(db.update).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ reason: "impersonation_state_unknown" }) }));
  });
  it("does not update a subscriber outside the active project", async () => {
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue(null);
    expect((await rotateSubscriberWebhookSecret(id)).success).toBe(false);
    expect(db.update).not.toHaveBeenCalled();
  });
  it("rejects invalid IDs before querying", async () => {
    expect((await rotateSubscriberWebhookSecret("invalid")).success).toBe(false);
    expect(db.query.statusPageSubscribers.findFirst).not.toHaveBeenCalled();
  });
});
