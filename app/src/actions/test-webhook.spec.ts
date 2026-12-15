jest.mock("@/utils/db", () => ({ db: {
  query: { statusPageSubscribers: { findFirst: jest.fn() }, statusPages: { findFirst: jest.fn() } },
  update: jest.fn(),
} }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/webhook-delivery.service", () => ({ deliverWebhook: jest.fn() }));
import { db } from "@/utils/db";
import { requireProjectContext } from "@/lib/project-context";
import { deliverWebhook } from "@/lib/webhook-delivery.service";
import { encryptWebhookSecret } from "@/lib/subscriber-tokens";
import { testWebhook } from "./test-webhook";
import { logAuditEvent } from "@/lib/audit-logger";

const id = "550e8400-e29b-41d4-a716-446655440000";

it("clears quarantine when the admin test succeeds", async () => {
  (requireProjectContext as jest.Mock).mockResolvedValue({ userId: "u", organizationId: "org", project: { id: "p" } });
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id });
  (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
    id, mode: "webhook", endpoint: "https://example.com/h", webhookSecretEncrypted: encryptWebhookSecret("s"), quarantinedAt: new Date(),
  });
  (deliverWebhook as jest.Mock).mockResolvedValue({ success: true, statusCode: 200 });
  const set = jest.fn().mockReturnValue({ where: jest.fn() });
  (db.update as jest.Mock).mockReturnValue({ set });

  await testWebhook({ subscriberId: id, statusPageId: id });

  expect(set).toHaveBeenCalledWith(expect.objectContaining({ webhookFailures: 0, quarantinedAt: null }));
});

it("does not touch the secret when the subscriber has no endpoint", async () => {
  (requireProjectContext as jest.Mock).mockResolvedValue({ userId: "u", organizationId: "org", project: { id: "p" } });
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id });
  (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
    id, mode: "webhook", endpoint: null, webhookSecretEncrypted: null,
  });
  (db.update as jest.Mock).mockClear();
  const result = await testWebhook({ subscriberId: id, statusPageId: id });
  expect(result.success).toBe(false);
  expect(db.update).not.toHaveBeenCalled();
});

it("keeps the URL path and query token out of logs and audit metadata", async () => {
  const url = "https://hooks.example.com/alert/path-secret?token=query-secret";
  (requireProjectContext as jest.Mock).mockResolvedValue({ userId: "u", organizationId: "org", project: { id: "p" } });
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id });
  (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
    id, mode: "webhook", endpoint: url, webhookSecretEncrypted: encryptWebhookSecret("s"), quarantinedAt: null,
  });
  (deliverWebhook as jest.Mock).mockResolvedValue({ success: true, statusCode: 200 });
  (db.update as jest.Mock).mockReturnValue({ set: jest.fn().mockReturnValue({ where: jest.fn() }) });
  const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await testWebhook({ subscriberId: id, statusPageId: id });
    const seen = JSON.stringify([log.mock.calls, (logAuditEvent as jest.Mock).mock.calls]);
    expect(seen).not.toContain("path-secret");
    expect(seen).not.toContain("query-secret");
    expect(seen).toContain("hooks.example.com");
  } finally {
    log.mockRestore();
  }
});
