const mockSendEmail = jest.fn(async (_o?: unknown): Promise<{ success: boolean; skipped?: boolean }> => ({ success: true }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail: mockSendEmail }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderStatusPageVerificationEmail: jest.fn(async () => ({ subject: "s", text: "t", html: "h" })) }));
jest.mock("@/lib/incident-notifications/status-page-email-logo", () => ({ statusPageEmailLogoUrl: (ref?: string | null) => (ref ? `https://app.test/api/assets/${ref}` : undefined) }));
jest.mock("@/lib/status-page-subscription-rate-limit", () => ({ allowStatusPageSubscription: jest.fn(async () => true) }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/utils/db", () => {
  const db: Record<string, unknown> = {
    query: {
      statusPages: {
        findFirst: jest.fn(),
      },
      statusPageSubscribers: {
        findFirst: jest.fn(),
      },
    },
    delete: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    select: jest.fn(),
  };
  // A transaction runs its callback on the same mock, so the scope writes land on the same spies.
  db.transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { db };
});

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

jest.mock("@/lib/webhook-utils", () => ({
  generateWebhookSecret: jest.fn(() => "test-webhook-secret"),
}));

jest.mock("@/lib/slack-delivery.service", () => ({
  ...jest.requireActual("@/lib/slack-delivery.service"),
  deliverSlackText: jest.fn(async () => ({ success: true })),
}));

jest.mock("drizzle-orm", () => {
  const actual = jest.requireActual("drizzle-orm");
  return { ...actual, eq: jest.fn(actual.eq) };
});

jest.mock("@/lib/incident-notifications/webhook-verification", () => ({
  sendWebhookChallenge: jest.fn(async () => ({ verified: true })),
}));

const mockSubscriberLimit = jest.fn(async (): Promise<{ allowed: boolean; error?: string }> => ({ allowed: true }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkSubscriberLimit: () => mockSubscriberLimit() }));

import { eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { encryptWebhookSecret, hashVerificationToken } from "@/lib/subscriber-tokens";
import { statusPageSubscribers } from "@/db/schema";
import { deliverSlackText } from "@/lib/slack-delivery.service";
import { renderStatusPageVerificationEmail } from "@/lib/email-renderer";
import { subscribeToStatusPage } from "./subscribe-to-status-page";
import { allowStatusPageSubscription } from "@/lib/status-page-subscription-rate-limit";
import { sendWebhookChallenge } from "@/lib/incident-notifications/webhook-verification";

const mockDb = db as jest.Mocked<typeof db>;

describe("subscribeToStatusPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();

    (
      mockDb.query.statusPages.findFirst as unknown as jest.Mock
    ).mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000123",
      status: "published",
      allowPageSubscribers: true,
      allowIncidentSubscribers: false,
      allowEmailSubscribers: true,
      allowWebhookSubscribers: true,
      allowSlackSubscribers: true,
      name: "Test Status Page",
      subdomain: "test",
    } as never);

    (
      mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock
    ).mockResolvedValue(null);

    (mockDb.delete as jest.Mock).mockImplementation(() => ({
      where: jest.fn().mockResolvedValue(undefined),
    }));

    (mockDb.insert as jest.Mock).mockImplementation(() => ({
      values: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([
          {
            id: "00000000-0000-4000-8000-000000000999",
          },
        ]),
      }),
    }));
  });

  it("allows non-incident webhook subscriptions when incident subscribers are disabled", async () => {
    const result = await subscribeToStatusPage({
      statusPageId: "00000000-0000-4000-8000-000000000123",
      subscriptionMode: "webhook",
      endpoint: "https://example.com/webhooks/status",
      subscribeToAllComponents: true,
      subscribeToAllIncidents: false,
    });

    expect(result.success).toBe(true);
    expect(result.message).toContain("Webhook subscription verified");
    expect(mockDb.insert).toHaveBeenCalled();
    // The secret goes only to the endpoint, inside the challenge; the anonymous caller never sees it.
    expect(result).not.toHaveProperty("webhookSecret");
    expect(JSON.stringify(result)).not.toContain("test-webhook-secret");
    expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({ webhookSecret: "test-webhook-secret" }));
  });

  it("blocks explicit incident-interest subscriptions when incident subscribers are disabled", async () => {
    const result = await subscribeToStatusPage({
      statusPageId: "00000000-0000-4000-8000-000000000123",
      subscriptionMode: "webhook",
      endpoint: "https://example.com/webhooks/status",
      subscribeToAllComponents: true,
      subscribeToAllIncidents: true,
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe(
      "Incident subscriptions are disabled for this status page"
    );
    expect(mockDb.query.statusPageSubscribers.findFirst).not.toHaveBeenCalled();
  });

  describe("resubscribing an existing webhook endpoint", () => {
    const endpoint = "https://example.com/webhooks/status";
    const rowId = "00000000-0000-4000-8000-000000000777";
    let set: jest.Mock;
    beforeEach(() => {
      set = jest.fn().mockReturnValue({ where: jest.fn().mockReturnValue(Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: "x" }] })) });
      (mockDb.update as jest.Mock).mockReturnValue({ set });
      (mockDb.delete as jest.Mock).mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
      (sendWebhookChallenge as jest.Mock).mockReset();
    });
    afterEach(() => (sendWebhookChallenge as jest.Mock).mockReset().mockImplementation(async () => ({ verified: true })));
    const existing = (o: Record<string, unknown>) =>
      (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue({
        id: rowId, mode: "webhook", endpoint, verifiedAt: new Date(), purgeAt: null, quarantinedAt: null, ...o,
      });
    const subscribe = () => subscribeToStatusPage({
      statusPageId: "00000000-0000-4000-8000-000000000123", subscriptionMode: "webhook", endpoint,
      subscribeToAllComponents: true, subscribeToAllIncidents: false,
    });
    const written = () => set.mock.calls.map((c) => c[0]);

    it.each([
      ["quarantined", { quarantinedAt: new Date() }],
      ["unsubscribed", { purgeAt: new Date(Date.now() + 86400000) }],
    ])("leaves a %s row exactly as it was when the challenge fails", async (_n, over) => {
      existing(over);
      (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: false, error: "Could not reach the endpoint" });
      const result = await subscribe();
      expect(result).toMatchObject({ requiresVerification: true });
      for (const w of written()) {
        expect(w).not.toHaveProperty("verifiedAt");
        expect(w).not.toHaveProperty("quarantinedAt");
        expect(w).not.toHaveProperty("purgeAt");
        expect(w).not.toHaveProperty("webhookFailures");
      }
      expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
      // selections are not rewritten
      expect(mockDb.delete).not.toHaveBeenCalled();
      expect(result.message).toMatch(/did not confirm.*Try again/);
      expect(result.message).not.toMatch(/unchanged/);
    });

    it("applies the new selection only after a successful challenge, which clears the old state itself", async () => {
      existing({ quarantinedAt: new Date() });
      // the real challenge runs the callback inside its activation transaction
      (sendWebhookChallenge as jest.Mock).mockImplementation(async (p: { onActivate?: (e: unknown) => Promise<void> }) => {
        await p.onActivate?.(mockDb);
        return { verified: true };
      });
      const result = await subscribe();
      expect(result).toMatchObject({ success: true, requiresVerification: false });
      expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
      expect(mockDb.delete).toHaveBeenCalled();
    });

    it("aborts the activation when a requested component or incident was deleted meanwhile", async () => {
      existing({ quarantinedAt: new Date() });
      const wanted = "00000000-0000-4000-8000-0000000000aa";
      const executor = { delete: jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) })), insert: jest.fn(),
        select: jest.fn(() => ({ from: () => ({ where: async () => [] }) })) };
      let activation: unknown;
      (mockDb.select as jest.Mock).mockReturnValueOnce({ from: () => ({ where: async () => [{ id: wanted }] }) });
      (sendWebhookChallenge as jest.Mock).mockImplementation(async (p: { onActivate: (e: unknown) => Promise<void> }) => {
        activation = p.onActivate(executor);
        await activation;
        return { verified: true };
      });
      const result = await subscribeToStatusPage({
        statusPageId: "00000000-0000-4000-8000-000000000123", subscriptionMode: "webhook", endpoint,
        subscribeToAllComponents: false, selectedComponentIds: [wanted], subscribeToAllIncidents: false,
      } as never);
      expect(result.success).toBe(false);
      expect(sendWebhookChallenge).toHaveBeenCalled();
      await expect(activation).rejects.toThrow(/no longer exists/);
      expect(executor.insert).not.toHaveBeenCalled();
    });

    it("rewrites a never-verified row's scope in one transaction", async () => {
      existing({ verifiedAt: null });
      (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: false, error: "x" });
      (mockDb.transaction as jest.Mock).mockClear();
      await subscribe();
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    });

    it("writes the scope strictly: a component deleted after the pre-check aborts instead of saving an empty (all) scope", async () => {
      existing({ verifiedAt: null });
      const wanted = "00000000-0000-4000-8000-0000000000aa";
      (mockDb.select as jest.Mock)
        .mockReturnValueOnce({ from: () => ({ where: async () => [{ id: wanted }] }) }) // pre-check
        .mockReturnValueOnce({ from: () => ({ where: async () => [] }) }); // deleted before the write
      (mockDb.insert as jest.Mock).mockClear();
      const result = await subscribeToStatusPage({
        statusPageId: "00000000-0000-4000-8000-000000000123", subscriptionMode: "webhook", endpoint,
        subscribeToAllComponents: false, selectedComponentIds: [wanted], subscribeToAllIncidents: false,
      } as never);
      expect(result.success).toBe(false);
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(sendWebhookChallenge).not.toHaveBeenCalled();
    });

    it("claims the row at a known version and hands it to the challenge", async () => {
      existing({ quarantinedAt: new Date() });
      (sendWebhookChallenge as jest.Mock).mockResolvedValue({ verified: false, error: "x" });
      await subscribe();
      const claimedAt = set.mock.calls[0][0].updatedAt;
      expect(claimedAt).toBeInstanceOf(Date);
      expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({ resume: true, expectedUpdatedAt: claimedAt }));
    });

    it("does not report success when saving the scope fails inside the activation", async () => {
      existing({ quarantinedAt: new Date() });
      (sendWebhookChallenge as jest.Mock).mockRejectedValue(new Error("sync failed"));
      const result = await subscribe();
      expect(result.success).toBe(false);
    });
  });

  describe.each([
    ["slack", "https://hooks.slack.com/services/T/B/x"],
  ])("resubscribing an existing %s endpoint", (mode, endpoint) => {
    let set: jest.Mock;
    beforeEach(() => {
      set = jest.fn().mockReturnValue({ where: jest.fn().mockReturnValue(Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: "x" }] })) });
      (mockDb.update as jest.Mock).mockReturnValue({ set });
    });
    const subscribe = () =>
      subscribeToStatusPage({
        statusPageId: "00000000-0000-4000-8000-000000000123",
        subscriptionMode: mode as "webhook" | "slack",
        endpoint,
        subscribeToAllComponents: true,
        subscribeToAllIncidents: false,
      });
    const existing = (o: Record<string, unknown>) =>
      (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue({
        id: "00000000-0000-4000-8000-000000000777", mode, endpoint, verifiedAt: new Date(),
        purgeAt: null, quarantinedAt: null, ...o,
      });

    it("clears quarantine and the failure counter", async () => {
      existing({ quarantinedAt: new Date() });
      const result = await subscribe();
      expect(result.success).toBe(true);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ quarantinedAt: null, webhookFailures: 0 }));
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ verifiedAt: null }));
    });

    it("reactivates a row inside its unsubscribe grace period", async () => {
      existing({ purgeAt: new Date(Date.now() + 86400000) });
      const result = await subscribe();
      expect(result.success).toBe(true);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ purgeAt: null }));
    });

    it("still reports an active, healthy endpoint as already subscribed", async () => {
      existing({});
      expect(await subscribe()).toMatchObject({ success: false, code: "already_subscribed" });
      expect(set).not.toHaveBeenCalled();
    });
  });

  it("tells an already verified email subscriber where to manage the subscription", async () => {
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000777", email: "a@example.com", mode: "email",
      verifiedAt: new Date(), purgeAt: null,
    });
    const result = await subscribeToStatusPage({
      statusPageId: "00000000-0000-4000-8000-000000000123",
      subscriptionMode: "email",
      email: "a@example.com",
      subscribeToAllComponents: true,
      subscribeToAllIncidents: false,
    });
    expect(result.message).toMatch(/unsubscribe link/i);
  });
});

describe("public subscribe hardening", () => {
  const pageId = "00000000-0000-4000-8000-000000000123";
  const row = (o: Record<string, unknown>) =>
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000777", verifiedAt: null, purgeAt: null, quarantinedAt: null, ...o,
    });
  let set: jest.Mock;
  let claimedRows: unknown[];
  beforeEach(() => {
    jest.clearAllMocks();
    (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue({
      id: pageId, status: "published", allowPageSubscribers: true, allowIncidentSubscribers: false,
      allowEmailSubscribers: true, allowWebhookSubscribers: true, allowSlackSubscribers: true, name: "Acme internal", headline: "Acme Status", subdomain: "p",
    });
    claimedRows = [{ id: "x" }];
    set = jest.fn().mockReturnValue({ where: jest.fn().mockReturnValue(Object.assign(Promise.resolve(undefined), { returning: async () => claimedRows })) });
    (mockDb.update as jest.Mock).mockReturnValue({ set });
  });

  const email = () =>
    subscribeToStatusPage({ statusPageId: pageId, subscriptionMode: "email", email: "a@example.com", subscribeToAllComponents: true, subscribeToAllIncidents: false });

  // A rollback must be scoped to the token this request sent, so a newer request's row is never overwritten.
  const expectRollbackScopedToSentToken = (write: "update" | "delete") => {
    const { verificationUrl } = jest.mocked(renderStatusPageVerificationEmail).mock.calls.at(-1)![0] as { verificationUrl: string };
    const sentHash = hashVerificationToken(verificationUrl.split("/").pop()!);
    expect(eq).toHaveBeenCalledWith(statusPageSubscribers.verificationTokenHash, sentHash);
    // The rollback's WHERE itself must require both the row id and the sent token (AND, not OR).
    const builder = write === "update" ? set.mock.results.at(-1)!.value : (mockDb.delete as jest.Mock).mock.results.at(-1)!.value;
    const where = new PgDialect().sqlToQuery(builder.where.mock.calls.at(-1)[0] as SQL);
    expect(where.sql).toMatch(/\("status_page_subscribers"\."id" = \$\d+ and "status_page_subscribers"\."verification_token_hash" = \$\d+ and "status_page_subscribers"\."verified_at" is null\)/);
    expect(where.params).toContain(sentHash);
  };

  it("does not rotate the token of a pending email subscriber again within the cooldown", async () => {
    row({ mode: "email", email: "a@example.com", updatedAt: new Date() });
    claimedRows = []; // the atomic UPDATE ... WHERE updated_at < cutoff matched nothing
    expect(await email()).toMatchObject({ success: true, requiresVerification: true });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  describe("what the reply gives away about an email address", () => {
    const now = () => new Date();
    const hourAgo = () => new Date(Date.now() - 60 * 60_000);
    const states: Array<[string, () => void]> = [
      ["new", () => {
        (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(null);
        (mockDb.insert as jest.Mock).mockReturnValue({ values: () => ({ returning: async () => [{ id: "00000000-0000-4000-8000-000000000999" }] }) });
        (mockDb.delete as jest.Mock).mockReturnValue({ where: async () => undefined });
      }],
      ["pending", () => row({ mode: "email", updatedAt: hourAgo() })],
      ["pending and mailed a moment ago", () => { row({ mode: "email", updatedAt: now() }); claimedRows = []; }],
      ["unsubscribed", () => row({ mode: "email", verifiedAt: hourAgo(), purgeAt: new Date(Date.now() + 86_400_000) })],
      ["unsubscribed and just reactivated", () => { row({ mode: "email", purgeAt: new Date(Date.now() + 86_400_000) }); claimedRows = []; }],
      ["confirmed", () => row({ mode: "email", verifiedAt: hourAgo() })],
    ];
    const reply = async (prepare: () => void) => {
      claimedRows = [{ id: "x" }];
      prepare();
      return email();
    };

    it("is identical whether the address is new, pending or confirmed", async () => {
      const replies = [];
      for (const [, prepare] of states) replies.push(await reply(prepare));
      expect(replies[0]).toMatchObject({ success: true, requiresVerification: true });
      // Tells an existing subscriber how to change the selection, in every case.
      expect(replies[0].message).toMatch(/already subscribed.*unsubscribe link in any update email, then subscribe again/i);
      for (const other of replies) expect(other).toStrictEqual(replies[0]);
    });

    it("is identical on a page that is at its subscriber limit", async () => {
      const page = await (mockDb.query.statusPages.findFirst as unknown as jest.Mock)();
      (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue({ ...page, organizationId: "org" });
      (mockDb.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => [{ value: 1 }] }) });
      mockSubscriberLimit.mockResolvedValue({ allowed: false, error: "Subscriber limit reached." });
      try {
        for (const [, prepare] of states) {
          expect(await reply(prepare)).toStrictEqual({ success: false, code: "limit_reached", message: "Subscriber limit reached." });
        }
        expect(mockSendEmail).not.toHaveBeenCalled();
      } finally {
        mockSubscriberLimit.mockResolvedValue({ allowed: true });
      }
    });
  });

  it("resends the verification email once the cooldown has passed", async () => {
    row({ mode: "email", email: "a@example.com", updatedAt: new Date(Date.now() - 10 * 60_000) });
    expect((await email()).success).toBe(true);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ verificationTokenHash: expect.any(String) }));
  });

  it("saves a new subscriber and its scope in one transaction, and sends nothing when that transaction fails", async () => {
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(null);
    (mockDb.insert as jest.Mock).mockReturnValue({
      values: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{ id: "00000000-0000-4000-8000-000000000999" }]) }),
    });
    (mockDb.delete as jest.Mock).mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    await email();
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);

    // The scope write fails, so the transaction rejects: the subscriber is rolled back with it and no email goes out.
    mockSendEmail.mockClear();
    (mockDb.transaction as jest.Mock).mockRejectedValueOnce(new Error("scope write failed"));
    expect(await email()).toMatchObject({ success: false });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("tells the visitor to reload when a selected component was deleted while the dialog was open", async () => {
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(null);
    (mockDb.transaction as jest.Mock).mockRejectedValueOnce(new Error("A selected component no longer exists"));
    const result = await email();
    expect(result).toEqual({ success: false, code: "selection_gone", message: expect.stringMatching(/Reload the page/) });
  });

  it("rejects a component deleted before the write, before any row is saved", async () => {
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(null);
    (mockDb.select as jest.Mock).mockReturnValueOnce({ from: () => ({ where: async () => [] }) });
    const result = await subscribeToStatusPage({
      statusPageId: pageId, subscriptionMode: "email", email: "a@example.com",
      subscribeToAllComponents: false, selectedComponentIds: ["00000000-0000-4000-8000-0000000000aa"], subscribeToAllIncidents: false,
    } as never);
    expect(result).toEqual({ success: false, code: "selection_gone", message: "A selected component is unavailable." });
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("removes a newly inserted row when the verification email fails, so an immediate retry is allowed", async () => {
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(null);
    (mockDb.insert as jest.Mock).mockReturnValue({
      values: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{ id: "00000000-0000-4000-8000-000000000999" }]) }),
    });
    const where = jest.fn().mockResolvedValue(undefined);
    (mockDb.delete as jest.Mock).mockReturnValue({ where });
    mockSendEmail.mockResolvedValueOnce({ success: false });

    const result = await email();

    expect(result).toEqual({
      success: false,
      code: "not_delivered",
      message: "Failed to send verification email. Please try again later or contact support.",
    });
    const deleted = (mockDb.delete as jest.Mock).mock.calls.at(-1)?.[0];
    expect(deleted).toBe(statusPageSubscribers);
    expectRollbackScopedToSentToken("delete");
  });

  it("removes the new row when the recipient is skipped as undeliverable instead of reporting a sent email", async () => {
    (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(null);
    (mockDb.insert as jest.Mock).mockReturnValue({
      values: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{ id: "00000000-0000-4000-8000-000000000999" }]) }),
    });
    (mockDb.delete as jest.Mock).mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    mockSendEmail.mockResolvedValueOnce({ success: true, skipped: true });

    expect((await email()).success).toBe(false);
    expect(mockDb.delete).toHaveBeenCalledWith(statusPageSubscribers);
  });

  it("keeps an unsubscribed row's purge date when reactivating fails to send the email", async () => {
    const purgeAt = new Date(Date.now() + 86_400_000);
    const verifiedAt = new Date(Date.now() - 86_400_000);
    row({ mode: "email", email: "a@example.com", purgeAt, verifiedAt, verificationTokenHash: "old-hash" });
    mockSendEmail.mockResolvedValueOnce({ success: false });

    expect((await email()).success).toBe(false);
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ verificationTokenHash: "old-hash", purgeAt, verifiedAt }));
    expectRollbackScopedToSentToken("update");
  });

  it("rolls a skipped (undeliverable) recipient back on the reactivate and pending-resend paths", async () => {
    const purgeAt = new Date(Date.now() + 86_400_000);
    row({ mode: "email", email: "a@example.com", purgeAt, verificationTokenHash: "old-hash" });
    mockSendEmail.mockResolvedValueOnce({ success: true, skipped: true });
    expect((await email()).success).toBe(false);
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ verificationTokenHash: "old-hash", purgeAt }));

    const before = new Date(Date.now() - 10 * 60_000);
    row({ mode: "email", email: "a@example.com", updatedAt: before, verificationTokenHash: "old-hash" });
    mockSendEmail.mockResolvedValueOnce({ success: true, skipped: true });
    expect((await email()).success).toBe(false);
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ verificationTokenHash: "old-hash", updatedAt: before }));
  });

  it.each([
    ["the snapshot hash", "old-hash", /"purge_at" is not null and "status_page_subscribers"\."verification_token_hash" = \$\d+/],
    ["a null hash", null, /"purge_at" is not null and "status_page_subscribers"\."verification_token_hash" is null/],
  ])("claims a reactivation only against %s of the row it read", async (_n, hash, pattern) => {
    row({ mode: "email", email: "a@example.com", purgeAt: new Date(Date.now() + 86_400_000), verificationTokenHash: hash });
    await email();
    const builder = set.mock.results[0].value;
    const where = new PgDialect().sqlToQuery(builder.where.mock.calls[0][0] as SQL);
    expect(where.sql).toMatch(pattern);
    if (hash) expect(where.params).toContain(hash);
  });

  it("does not send or rotate when another reactivation already claimed an unsubscribed row", async () => {
    row({ mode: "email", email: "a@example.com", purgeAt: new Date(Date.now() + 86_400_000), verificationTokenHash: "old-hash" });
    claimedRows = [];
    const result = await email();
    expect(result).toMatchObject({ success: true, requiresVerification: true });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("puts a pending row back when the resent verification email fails, so the cooldown does not block a retry", async () => {
    const before = new Date(Date.now() - 10 * 60_000);
    row({ mode: "email", email: "a@example.com", updatedAt: before, verificationTokenHash: "old-hash" });
    mockSendEmail.mockResolvedValueOnce({ success: false });

    const result = await email();

    expect(result.success).toBe(false);
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ verificationTokenHash: "old-hash", updatedAt: before }));
    expectRollbackScopedToSentToken("update");
  });

  it("names the page by its public headline and shows its logo in a new subscriber's verification email", async () => {
    (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue({
      id: pageId, status: "published", allowPageSubscribers: true, allowIncidentSubscribers: false,
      allowEmailSubscribers: true, allowWebhookSubscribers: true, allowSlackSubscribers: true,
      name: "Acme internal", headline: "Acme Status", subdomain: "acme", language: "en",
      transactionalLogo: "status-pages/acme/logo/logo.png",
    });
    expect((await email()).success).toBe(true);
    const sent = jest.mocked(renderStatusPageVerificationEmail).mock.calls[0][0];
    expect(sent).toMatchObject({ statusPageName: "Acme Status" });
    // A first-time subscriber gets the page logo too, not only resends.
    expect(sent.logoUrl).toEqual(expect.stringContaining("status-pages/acme/logo/logo.png"));
  });

  it("re-sends the secret stored at signup, not a new one, when a never-verified webhook row is re-subscribed", async () => {
    row({ mode: "webhook", endpoint: "https://example.com/webhooks/status", webhookSecretEncrypted: encryptWebhookSecret("stored-secret") });
    const result = await subscribeToStatusPage({
      statusPageId: pageId, subscriptionMode: "webhook", endpoint: "https://example.com/webhooks/status",
      subscribeToAllComponents: true, subscribeToAllIncidents: false,
    });
    expect(result).not.toHaveProperty("webhookSecret");
    expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({ webhookSecret: "stored-secret" }));
  });

  it("sends a signing secret only to the endpoint when a never-verified webhook row is re-subscribed", async () => {
    row({ mode: "webhook", endpoint: "https://example.com/webhooks/status" });
    const result = await subscribeToStatusPage({
      statusPageId: pageId, subscriptionMode: "webhook", endpoint: "https://example.com/webhooks/status",
      subscribeToAllComponents: true, subscribeToAllIncidents: false,
    });
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("webhookSecret");
    expect(JSON.stringify(result)).not.toContain("test-webhook-secret");
    expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.objectContaining({ webhookSecret: "test-webhook-secret" }));
    // The candidate is saved on the pending row before it is sent, so a retry after a lost response reuses it.
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ verifiedAt: null }));
    const saveOrder = set.mock.invocationCallOrder[set.mock.calls.findIndex(([v]) => "webhookSecretEncrypted" in v)];
    expect(saveOrder).toBeLessThan(jest.mocked(sendWebhookChallenge).mock.invocationCallOrder[0]);
  });

  it("does not rotate the secret of a webhook row submitted within the cooldown", async () => {
    row({ mode: "webhook", endpoint: "https://example.com/webhooks/status", updatedAt: new Date() });
    claimedRows = [];
    const result = await subscribeToStatusPage({
      statusPageId: pageId, subscriptionMode: "webhook", endpoint: "https://example.com/webhooks/status",
      subscribeToAllComponents: true, subscribeToAllIncidents: false,
    });
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("webhookSecret");
    expect(sendWebhookChallenge).not.toHaveBeenCalled();
  });

  it.each([
    ["quarantined", { quarantinedAt: new Date(), verifiedAt: new Date() }],
    ["unsubscribed (grace period)", { purgeAt: new Date(Date.now() + 86400000), verifiedAt: new Date() }],
  ])("keeps the stored secret and returns none for a %s webhook row", async (_n, over) => {
    row({ mode: "webhook", endpoint: "https://example.com/webhooks/status", ...over });
    const result = await subscribeToStatusPage({
      statusPageId: pageId, subscriptionMode: "webhook", endpoint: "https://example.com/webhooks/status",
      subscribeToAllComponents: true, subscribeToAllIncidents: false,
    });
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("webhookSecret");
    expect(sendWebhookChallenge).toHaveBeenCalledWith(expect.not.objectContaining({ webhookSecret: expect.anything() }));
    const written = set.mock.calls[0][0];
    expect(written).not.toHaveProperty("webhookSecretEncrypted");
    expect(written).not.toHaveProperty("verifiedAt");
      expect(written).not.toHaveProperty("quarantinedAt");
      expect(written).not.toHaveProperty("purgeAt");
  });

  it("looks webhook rows up by mode, so a Slack row with the same URL is never touched", async () => {
    row({ mode: "slack", endpoint: "https://hooks.slack.com/services/T/B/x" });
    await subscribeToStatusPage({
      statusPageId: pageId, subscriptionMode: "webhook", endpoint: "https://hooks.slack.com/services/T/B/x",
      subscribeToAllComponents: true, subscribeToAllIncidents: false,
    });
    const lookup = (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mock.calls[0][0];
    const seen: unknown[] = [];
    const eqFn = (col: unknown, val: unknown) => (seen.push(val), {});
    lookup.where({ statusPageId: 1, endpoint: 2, mode: 3 }, { and: () => ({}), eq: eqFn });
    expect(seen).toContain("webhook");
  });

  it.each(["https://evil.slack.com/services/T/B/x", "https://hooks.slack.com.evil.com/x", "http://hooks.slack.com/services/T/B/x"])(
    "rejects the non-hooks Slack endpoint %s",
    async (endpoint) => {
      const result = await subscribeToStatusPage({
        statusPageId: pageId, subscriptionMode: "slack", endpoint, subscribeToAllComponents: true, subscribeToAllIncidents: false,
      });
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/hooks\.slack\.com/);
    },
  );

  it("refuses a single-incident subscription when the incident is gone, instead of subscribing to everything", async () => {
    (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue({ id: pageId, status: "published", allowPageSubscribers: true, allowIncidentSubscribers: true, allowEmailSubscribers: true } as never);
    (mockDb.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => [] }) });
    const result = await subscribeToStatusPage({
      statusPageId: pageId, email: "a@example.com", subscriptionMode: "email",
      subscribeToAllComponents: false, subscribeToAllIncidents: false, selectedComponentIds: [], selectedIncidentIds: ["00000000-0000-4000-8000-0000000000aa"],
    });
    expect(result).toEqual({ success: false, code: "selection_gone", message: "This incident is no longer available." });
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it.each([
    ["too many requests", "rate_limited", () => jest.mocked(allowStatusPageSubscription).mockResolvedValueOnce(false), {}],
    ["a page that is not published", "not_available", () => (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue({ id: pageId, status: "draft" }), {}],
    ["a channel that was turned off", "not_available", () => (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue({ id: pageId, status: "published", allowPageSubscribers: true, allowEmailSubscribers: false }), {}],
    ["an empty selection", "nothing_selected", () => undefined, { subscribeToAllComponents: false }],
    ["an invalid address", "invalid_address", () => undefined, { email: "nope" }],
  ])("sends a stable code with the refusal for %s", async (_name, code, prepare, over) => {
    prepare();
    const result = await subscribeToStatusPage({ statusPageId: pageId, subscriptionMode: "email", email: "a@example.com", subscribeToAllComponents: true, subscribeToAllIncidents: false, ...over });
    expect(result).toEqual({ success: false, code, message: expect.any(String) });
  });

  describe("a webhook or Slack subscription is refused with a stable code", () => {
    const open = { id: pageId, status: "published", allowPageSubscribers: true, allowWebhookSubscribers: true, allowSlackSubscribers: true };
    const webhook = "https://example.com/webhooks/status";
    const slackUrl = "https://hooks.slack.com/services/T/B/x";
    it.each([
      ["the page is gone", "not_available", "webhook", webhook, null, undefined],
      ["subscriptions are off", "not_available", "webhook", webhook, { ...open, allowPageSubscribers: false }, undefined],
      ["webhooks are off", "not_available", "webhook", webhook, { ...open, allowWebhookSubscribers: false }, undefined],
      ["Slack is off", "not_available", "slack", slackUrl, { ...open, allowSlackSubscribers: false }, undefined],
      ["the webhook is on a private address", "invalid_address", "webhook", "https://10.0.0.1/hook", open, undefined],
      ["the webhook is subscribed already", "already_subscribed", "webhook", webhook, open, { verifiedAt: new Date() }],
      ["the limit is reached when a Slack channel comes back", "limit_reached", "slack", slackUrl, { ...open, organizationId: "org" }, { purgeAt: new Date(Date.now() + 86400000) }],
    ] as const)("when %s", async (_name, code, subscriptionMode, endpoint, page, existing) => {
      (mockDb.query.statusPages.findFirst as unknown as jest.Mock).mockResolvedValue(page);
      (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(
        existing && { id: "00000000-0000-4000-8000-000000000777", mode: subscriptionMode, endpoint, verifiedAt: null, purgeAt: null, quarantinedAt: null, ...existing },
      );
      if (code === "limit_reached") mockSubscriberLimit.mockResolvedValueOnce({ allowed: false });
      const result = await subscribeToStatusPage({ statusPageId: pageId, subscriptionMode, endpoint, subscribeToAllComponents: true, subscribeToAllIncidents: false });
      expect(result).toEqual({ success: false, code, message: expect.any(String) });
      expect(mockDb.insert).not.toHaveBeenCalled();
    });
  });

  describe("Slack channel verification", () => {
    const slack = () =>
      subscribeToStatusPage({
        statusPageId: pageId, subscriptionMode: "slack", endpoint: "https://hooks.slack.com/services/T/B/x",
        subscribeToAllComponents: true, subscribeToAllIncidents: false,
      });
    const insertReturning = (row: Record<string, unknown>) => {
      const values = jest.fn().mockReturnValue({ returning: async () => [row] });
      (mockDb.insert as jest.Mock).mockReturnValue({ values });
      return values;
    };

    it("stores a new Slack subscriber unverified and posts a confirmation link carrying the token", async () => {
      (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(undefined);
      const values = insertReturning({ id: "00000000-0000-4000-8000-000000000888" });
      const result = await slack();
      expect(result).toMatchObject({ success: true, requiresVerification: true });
      const stored = values.mock.calls[0][0];
      expect(stored).toMatchObject({ mode: "slack", verifiedAt: null });
      expect(stored.verificationTokenHash).toEqual(expect.any(String));
      const [url, text] = jest.mocked(deliverSlackText).mock.calls[0];
      expect(url).toBe("https://hooks.slack.com/services/T/B/x");
      expect(text).toMatch(/\/status\/verify\/[0-9a-f]{64}/);
      expect(text).toContain('"Acme Status"');
    });

    it("reports failure when the confirmation message cannot be posted", async () => {
      (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(undefined);
      insertReturning({ id: "00000000-0000-4000-8000-000000000888" });
      jest.mocked(deliverSlackText).mockResolvedValueOnce({ success: false, error: "HTTP 404" });
      const where = jest.fn().mockResolvedValue(undefined);
      (mockDb.delete as jest.Mock).mockReturnValue({ where });
      const result = await slack();
      expect(result.success).toBe(false);
      expect(where).toHaveBeenCalled(); // the pending row is removed so a retry is not blocked
      expect(JSON.stringify(result)).not.toContain("hooks.slack.com");
    });

    it.each([
      ["slack", "https://hooks.slack.com/services/T/B/secret-token"],
      ["webhook", "https://example.com/hooks/secret-token"],
    ] as const)("never logs the %s URL when the database error echoes it", async (mode, endpoint) => {
      (mockDb.query.statusPageSubscribers.findFirst as unknown as jest.Mock).mockResolvedValue(undefined);
      const failure = Object.assign(new Error(`insert failed, params: ${endpoint}`), { name: "DrizzleQueryError", code: "23505" });
      (mockDb.insert as jest.Mock).mockImplementation(() => { throw failure; });
      const logged = jest.spyOn(console, "error").mockImplementation(() => {});
      const result = await subscribeToStatusPage({
        statusPageId: pageId, subscriptionMode: mode, endpoint, subscribeToAllComponents: true, subscribeToAllIncidents: false,
      });
      expect(result.success).toBe(false);
      expect(logged).toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-token");
      expect(JSON.stringify(logged.mock.calls)).toContain("DrizzleQueryError (23505)");
      logged.mockRestore();
    });

    it("restores an unsubscribed row's purge date when the confirmation cannot be posted", async () => {
      const purgeAt = new Date("2030-01-01T00:00:00.000Z");
      const verifiedAt = new Date("2029-01-01T00:00:00.000Z");
      const updatedAt = new Date(0);
      row({ mode: "slack", endpoint: "https://hooks.slack.com/services/T/B/x", verifiedAt, purgeAt, updatedAt, webhookFailures: 3 });
      jest.mocked(deliverSlackText).mockResolvedValueOnce({ success: false, error: "HTTP 404" });
      const result = await slack();
      expect(result.success).toBe(false);
      // First write clears the purge date for the resend; the last one puts the row back, cooldown anchor included.
      expect(set.mock.calls[0][0]).toMatchObject({ purgeAt: null, verifiedAt: null });
      expect(set.mock.calls.at(-1)![0]).toMatchObject({ purgeAt, verifiedAt, updatedAt, webhookFailures: 3 });
      // Scoped to the token this request posted, so a newer request's rotation is never undone.
      const sentToken = String(jest.mocked(deliverSlackText).mock.calls[0][1]).match(/\/status\/verify\/([0-9a-f]{64})/)![1];
      const where = new PgDialect().sqlToQuery(set.mock.results.at(-1)!.value.where.mock.calls.at(-1)[0] as SQL);
      expect(where.sql).toMatch(/\("status_page_subscribers"\."id" = \$\d+ and "status_page_subscribers"\."verification_token_hash" = \$\d+ and "status_page_subscribers"\."verified_at" is null\)/);
      expect(where.params).toContain(hashVerificationToken(sentToken));
      // The row's existing component and incident choices are only replaced after a successful post.
      expect(mockDb.delete).not.toHaveBeenCalled();
    });

    it("does not post to a channel again within the cooldown", async () => {
      row({ mode: "slack", endpoint: "https://hooks.slack.com/services/T/B/x", updatedAt: new Date() });
      claimedRows = [];
      const result = await slack();
      expect(result.success).toBe(false);
      expect(deliverSlackText).not.toHaveBeenCalled();
    });
  });
});
