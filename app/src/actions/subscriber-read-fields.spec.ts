jest.mock("@/utils/db", () => ({ db: {
  query: {
    statusPageSubscribers: { findMany: jest.fn(), findFirst: jest.fn() },
    statusPages: { findFirst: jest.fn() },
  },
} }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn(), hasPermission: jest.fn() }));
jest.mock("@/lib/email-service", () => ({ EmailService: jest.fn() }));
jest.mock("@/lib/email-renderer", () => ({ renderStatusPageVerificationEmail: jest.fn() }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/api-key-rate-limiter", () => ({
  apiKeyRateLimiter: { checkAndIncrement: jest.fn(async () => ({ allowed: true })) },
}));
import { db } from "@/utils/db";
import { hasPermission } from "@/lib/rbac/middleware";
import { requireProjectContext } from "@/lib/project-context";
import { getStatusPageSubscribers } from "./get-status-page-subscribers";
import { getSubscriberByToken } from "./unsubscribe-from-status-page";
import { signUnsubscribeToken } from "@/lib/subscriber-tokens";

const SENSITIVE = ["webhookSecret", "webhookSecretEncrypted", "verificationToken", "verificationTokenHash", "unsubscribeToken"];
const pageId = "550e8400-e29b-41d4-a716-446655440000";

describe("subscriber reads never select secrets or tokens", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireProjectContext as jest.Mock).mockResolvedValue({ organizationId: "org", project: { id: "project" } });
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: pageId });
    (db.query.statusPageSubscribers.findMany as jest.Mock).mockResolvedValue([]);
  });

  it("getStatusPageSubscribers selects an explicit allow-list", async () => {
    await getStatusPageSubscribers(pageId);
    const args = (db.query.statusPageSubscribers.findMany as jest.Mock).mock.calls[0][0];
    expect(args.columns).toBeDefined();
    for (const key of SENSITIVE) expect(args.columns[key]).toBeUndefined();
    expect(args.columns).toEqual({
      id: true,
      email: true,
      endpoint: true,
      mode: true,
      verifiedAt: true,
      quarantinedAt: true,
      createdAt: true,
      updatedAt: true,
    });
  });

  it("getSubscriberByToken selects an explicit allow-list", async () => {
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue(null);
    await getSubscriberByToken(signUnsubscribeToken(pageId));
    const args = (db.query.statusPageSubscribers.findFirst as jest.Mock).mock.calls[0][0];
    expect(args.columns).toBeDefined();
    for (const key of SENSITIVE) expect(args.columns[key]).toBeUndefined();
    expect(args.with.statusPage.columns).toEqual({ name: true, headline: true, language: true });
  });

  it("getSubscriberByToken names the page by its public headline and keeps the internal title out", async () => {
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
      id: pageId, email: "a@example.com", statusPageId: pageId, purgeAt: null,
      statusPage: { name: "Acme internal", headline: "Acme Status", language: "de" },
    });
    const result = await getSubscriberByToken(signUnsubscribeToken(pageId));
    expect(result.subscriber?.statusPage).toEqual({ name: "Acme Status", language: "de" });
  });

  it("masks Slack webhook URLs but leaves other endpoints intact for roles that manage subscribers", async () => {
    (hasPermission as jest.Mock).mockResolvedValue(true);
    const slack = "https://hooks.slack.com/services/T000/B000/SECRETVALUE1234";
    const hook = "https://example.com/hook";
    (db.query.statusPageSubscribers.findMany as jest.Mock).mockResolvedValue([
      { id: "1", mode: "slack", endpoint: slack, email: null },
      { id: "2", mode: "webhook", endpoint: hook, email: null },
    ]);
    const result = await getStatusPageSubscribers(pageId);
    expect(result.subscribers[0].endpoint).toBe("hooks.slack.com/…1234");
    expect(JSON.stringify(result)).not.toContain("SECRETVALUE");
    expect(result.subscribers[1].endpoint).toBe(hook);
  });

  it("shows viewers only scheme and host of a generic webhook URL", async () => {
    (hasPermission as jest.Mock).mockResolvedValue(false);
    (db.query.statusPageSubscribers.findMany as jest.Mock).mockResolvedValue([
      { id: "1", mode: "webhook", endpoint: "https://hooks.example.com/a/path-secret?token=query-secret", email: null },
      { id: "2", mode: "email", endpoint: null, email: "a@example.com" },
    ]);
    const result = await getStatusPageSubscribers(pageId);
    expect(result.subscribers[0].endpoint).toBe("https://hooks.example.com/…");
    expect(JSON.stringify(result)).not.toMatch(/path-secret|query-secret/);
    expect(result.subscribers[1].email).toBe("a@example.com");
    expect(hasPermission).toHaveBeenCalledWith("status_page", "update", expect.objectContaining({ projectId: expect.anything() }));
  });

  it("shows viewers only the host of Slack webhook URLs, with no trailing characters", async () => {
    (hasPermission as jest.Mock).mockResolvedValue(false);
    (db.query.statusPageSubscribers.findMany as jest.Mock).mockResolvedValue([
      { id: "1", mode: "slack", endpoint: "https://hooks.slack.com/services/T000/B000/SECRETVALUE1234", email: null },
    ]);
    const result = await getStatusPageSubscribers(pageId);
    expect(result.subscribers[0].endpoint).toBe("https://hooks.slack.com/…");
    expect(JSON.stringify(result)).not.toContain("1234");
  });

  it("does not count quarantined subscribers as verified", async () => {
    (db.query.statusPageSubscribers.findMany as jest.Mock).mockResolvedValue([
      { id: "1", mode: "webhook", endpoint: "https://example.com/a", verifiedAt: new Date(), quarantinedAt: null },
      { id: "2", mode: "webhook", endpoint: "https://example.com/b", verifiedAt: new Date(), quarantinedAt: new Date() },
    ]);
    const result = await getStatusPageSubscribers(pageId);
    expect(result.stats).toEqual({ total: 2, verified: 1, pending: 0, quarantined: 1 });
  });
});
