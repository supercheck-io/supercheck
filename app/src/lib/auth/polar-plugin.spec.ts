import { acknowledgeUnrecoverable } from "./polar-plugin";
import { UnrecoverableWebhookError } from "@/lib/webhooks/polar-webhooks";

jest.mock("@/lib/webhooks/polar-webhooks", () => {
  class UnrecoverableWebhookError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "UnrecoverableWebhookError";
    }
  }
  return { UnrecoverableWebhookError };
});

const recordUnrecoverableWebhook = jest.fn(async () => undefined);
jest.mock("@/lib/webhooks/polar-unrecoverable", () => ({ recordUnrecoverableWebhook }));
const reportProblem = jest.fn();
jest.mock("@/lib/sentry-lazy", () => ({ reportProblem: (...args: unknown[]) => reportProblem(...args) }));

describe("acknowledgeUnrecoverable", () => {
  beforeEach(() => jest.clearAllMocks());
  it("logs the event id and persists the failure outside the rolled-back transaction", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = Object.assign(new UnrecoverableWebhookError("Unknown product ID: p"), { context: { eventType: "subscription.active", eventId: "sub_9" } });
    const { onSubscriptionActive } = acknowledgeUnrecoverable({ onSubscriptionActive: async () => { throw failure; } });
    await expect(onSubscriptionActive!({} as never)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("event sub_9"));
    expect(recordUnrecoverableWebhook).toHaveBeenCalledWith(failure);
    // Raised as an error event (grouped by reason) so the acknowledged failure alerts, without tenant ids.
    expect(reportProblem).toHaveBeenCalledWith(
      "Polar webhook acknowledged without being applied",
      ["polar-webhook-unrecoverable", "Unknown product ID: p"],
      { handler: "onSubscriptionActive", eventType: "subscription.active" },
    );
    log.mockRestore();
  });

  it("acknowledges an event that can never be applied", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const { onSubscriptionUpdated } = acknowledgeUnrecoverable({
      onSubscriptionUpdated: async () => { throw new UnrecoverableWebhookError("Unknown product ID: p"); },
    });
    await expect(onSubscriptionUpdated!({} as never)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Unknown product ID: p"));
    log.mockRestore();
  });

  it("still fails retryable errors so Polar redelivers", async () => {
    const { onOrderPaid } = acknowledgeUnrecoverable({
      onOrderPaid: async () => { throw new Error("Waiting for subscription lifecycle event"); },
    });
    await expect(onOrderPaid!({} as never)).rejects.toThrow("Waiting for subscription lifecycle event");
    expect(reportProblem).not.toHaveBeenCalled();
  });
});
