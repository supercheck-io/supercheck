const sendEmail = jest.fn(async () => ({ success: true }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail }) } }));
jest.mock("@/emails/base-layout", () => ({ emailAppUrl: () => "https://app.example.com" }));
jest.mock("@/lib/slack-delivery.service", () => ({
  ...jest.requireActual("@/lib/slack-delivery.service"),
  deliverSlackText: jest.fn(async () => ({ success: true })),
}));
jest.mock("@/lib/webhook-delivery.service", () => ({ deliverWebhook: jest.fn(async () => ({ success: true })) }));
jest.mock("@/lib/subscriber-tokens", () => ({
  resolveWebhookSecret: jest.fn(() => "secret-value"),
  signUnsubscribeToken: jest.fn(() => "signed-token"),
}));
jest.mock("@/utils/db", () => ({
  db: { query: { statusPages: { findFirst: jest.fn() }, statusPageSubscribers: { findMany: jest.fn(), findFirst: jest.fn(async () => ({ id: "still here" })) } } },
}));

import { db } from "@/utils/db";
import { deliverSlackText } from "@/lib/slack-delivery.service";
import { deliverWebhook } from "@/lib/webhook-delivery.service";
import { notifyStatusPageClosed } from "./notify-status-page-closed";

const mockDb = db as unknown as {
  query: { statusPages: { findFirst: jest.Mock }; statusPageSubscribers: { findMany: jest.Mock } };
};

describe("notifyStatusPageClosed", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SECRET_ENCRYPTION_KEY = "k";
    // The page itself first; then, before each message, whether it is published again.
    mockDb.query.statusPages.findFirst.mockReset().mockResolvedValue(undefined).mockResolvedValueOnce({ name: "Acme internal", headline: "Acme <Status>" });
    mockDb.query.statusPageSubscribers.findMany.mockResolvedValue([
      { id: "1", mode: "email", email: "a@example.com" },
      { id: "2", mode: "slack", endpoint: "https://hooks.slack.com/services/T/B/x" },
      { id: "3", mode: "webhook", endpoint: "https://example.com/hook" },
    ]);
  });

  it("sends one closing message per active subscriber on every channel", async () => {
    await notifyStatusPageClosed("page");
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: "a@example.com",
      subject: "Acme <Status> is no longer published",
      text: expect.stringContaining("/status/unsubscribe/signed-token"),
      html: expect.stringContaining("Acme &lt;Status&gt;"),
    }));
    expect(deliverSlackText).toHaveBeenCalledWith(
      "https://hooks.slack.com/services/T/B/x",
      expect.stringContaining("Acme &lt;Status&gt;"),
    );
    expect(deliverWebhook).toHaveBeenCalledWith(
      "https://example.com/hook",
      expect.objectContaining({ type: "status_page.unpublished", statusPageId: "page" }),
      "secret-value",
    );
  });

  it("sends nothing without subscribers and never throws or logs addresses on failure", async () => {
    mockDb.query.statusPageSubscribers.findMany.mockResolvedValueOnce([]);
    await notifyStatusPageClosed("page");
    expect(sendEmail).not.toHaveBeenCalled();

    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    sendEmail.mockRejectedValueOnce(new Error("smtp down"));
    await expect(notifyStatusPageClosed("page")).resolves.toBeUndefined();
    expect(JSON.stringify([...error.mock.calls, ...log.mock.calls])).not.toContain("a@example.com");
    error.mockRestore();
    log.mockRestore();
  });

  it("keeps going when one subscriber's delivery throws", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    sendEmail.mockRejectedValueOnce(new Error("smtp down"));
    await notifyStatusPageClosed("page");
    expect(deliverSlackText).toHaveBeenCalledTimes(1);
    expect(deliverWebhook).toHaveBeenCalledTimes(1);
    error.mockRestore();
    log.mockRestore();
  });
});
