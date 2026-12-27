/** @jest-environment node */
const mockSend = jest.fn();
const mockSendOne = jest.fn();
const mockRender = jest.fn();
jest.mock("@/lib/email-service", () => ({
  EmailService: {
    getInstance: () => ({
      sendEmailToMultiple: (...args: unknown[]) => mockSend(...args),
      sendEmail: (...args: unknown[]) => mockSendOne(...args),
    }),
  },
}));
jest.mock("@/lib/email-renderer", () => ({
  renderTrialNotificationEmail: (...args: unknown[]) => mockRender(...args),
}));
const mockStopsPaging = jest.fn();
jest.mock("@/lib/on-call/plan", () => ({
  trialEndStopsPaging: (...args: unknown[]) => mockStopsPaging(...args),
}));
import {
  deliverTrialReminder,
  trialSubscribeUrl,
} from "./trial-reminder-delivery";

const delivery = {
  kind: "ending" as const,
  organizationId: "org",
  organizationName: "Acme",
  daysRemaining: 7,
  browserMinutes: 1000,
  monitorCount: 1,
  statusPageCount: 0,
  isEmpty: false,
  recipients: ["owner@example.com"],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockStopsPaging.mockResolvedValue(false);
  mockRender.mockResolvedValue({
    subject: "Subject",
    html: "<p>html</p>",
    text: "text",
  });
});

describe("trialSubscribeUrl", () => {
  it("links to the subscribe page on the app URL without a double slash", () => {
    expect(
      trialSubscribeUrl({
        NEXT_PUBLIC_APP_URL: "https://app.supercheck.io/",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://app.supercheck.io/subscribe");
  });

  it("never returns a relative link when no app URL is configured", () => {
    expect(trialSubscribeUrl({} as unknown as NodeJS.ProcessEnv)).toBe(
      "https://app.supercheck.io/subscribe",
    );
  });

  it("falls back to the auth URL", () => {
    expect(
      trialSubscribeUrl({
        BETTER_AUTH_URL: "https://auth.example.com",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("https://auth.example.com/subscribe");
  });
});

describe("deliverTrialReminder", () => {
  it.each([true, false])("tells the ending email whether paging stops: %s", async (stops) => {
    mockStopsPaging.mockResolvedValue(stops);
    mockSend.mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {} });
    await deliverTrialReminder(delivery);
    expect(mockStopsPaging).toHaveBeenCalledWith("org");
    expect(mockRender).toHaveBeenCalledWith(expect.objectContaining({ pagingStops: stops }));
  });

  it("looks it up for no other reminder", async () => {
    mockSend.mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {} });
    await deliverTrialReminder({ ...delivery, kind: "ended" });
    expect(mockStopsPaging).not.toHaveBeenCalled();
  });

  it("still sends the ending email when the on-call lookup fails", async () => {
    mockStopsPaging.mockRejectedValue(new Error("down"));
    mockSend.mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {} });
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(deliverTrialReminder(delivery)).resolves.toMatchObject({ done: true });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockRender).toHaveBeenCalledWith(expect.objectContaining({ pagingStops: false }));
    log.mockRestore();
  });

  it("renders the reminder and sends it to the owners", async () => {
    mockSend.mockResolvedValue({
      sentCount: 1,
      failedAddresses: [],
      errors: {},
    });
    await expect(deliverTrialReminder(delivery)).resolves.toMatchObject({ done: true });
    expect(mockRender).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationName: "Acme",
        kind: "ending",
        daysRemaining: 7,
      }),
    );
    expect(mockSend).toHaveBeenCalledWith({
      recipients: ["owner@example.com"],
      subject: "Subject",
      text: "text",
      html: "<p>html</p>",
    });
  });

  it("points the welcome button at project setup and the tip at the synthetic monitor docs", async () => {
    mockSend.mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {} });
    await deliverTrialReminder({ ...delivery, kind: "welcome" });
    expect(mockRender).toHaveBeenLastCalledWith(expect.objectContaining({ ctaUrl: "https://app.supercheck.io/setup" }));
    await deliverTrialReminder({ ...delivery, kind: "day3Tip" });
    expect(mockRender).toHaveBeenLastCalledWith(expect.objectContaining({ ctaUrl: "https://supercheck.io/docs/app/monitor#synthetic-monitor" }));
    await deliverTrialReminder({ ...delivery, kind: "ended" });
    expect(mockRender).toHaveBeenLastCalledWith(expect.objectContaining({ ctaUrl: undefined }));
  });

  it("reports failure when nothing was delivered, so the reminder is retried", async () => {
    mockSend.mockResolvedValue({
      sentCount: 0,
      failedAddresses: ["owner@example.com"],
      errors: {},
    });
    await expect(deliverTrialReminder(delivery)).resolves.toMatchObject({ done: false });
  });

  it("passes on that the mail server failed", async () => {
    mockSend.mockResolvedValue({ sentCount: 0, failedAddresses: ["owner@example.com"], errors: {}, skippedAddresses: [], serverFailed: true });
    await expect(deliverTrialReminder(delivery)).resolves.toEqual({ done: false, serverFailed: true });
  });

  it("does not send again when the message may already have gone out", async () => {
    mockSend.mockResolvedValue({ sentCount: 0, failedAddresses: ["owner@example.com"], errors: {}, skippedAddresses: [], maybeDelivered: true });
    await expect(deliverTrialReminder(delivery)).resolves.toMatchObject({ done: true });
  });

  it("sends an empty account to setup before the end, and invites a reply after it", async () => {
    mockSend.mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {}, skippedAddresses: [] });
    await deliverTrialReminder({ ...delivery, isEmpty: true });
    expect(mockRender).toHaveBeenLastCalledWith(expect.objectContaining({ ctaUrl: "https://app.supercheck.io/setup" }));
    expect(mockSend.mock.lastCall[0].replyTo).toBeUndefined();
    await deliverTrialReminder({ ...delivery, kind: "ended", isEmpty: true });
    expect(mockRender).toHaveBeenLastCalledWith(expect.objectContaining({ ctaUrl: undefined }));
    expect(mockSend.mock.lastCall[0].replyTo).toBe("hello@supercheck.io");
  });

  it("counts a reminder as handled when every address was skipped as undeliverable", async () => {
    mockSend.mockResolvedValue({ sentCount: 0, failedAddresses: [], errors: {}, skippedAddresses: ["owner@example.com"] });
    await expect(deliverTrialReminder(delivery)).resolves.toMatchObject({ done: true });
  });

  it("does not try the other people once the mail server has failed", async () => {
    process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
    mockSendOne.mockClear();
    mockSendOne.mockResolvedValue({ success: false, notDelivered: true, serverFailed: true });
    const userId = "01890f3e-1b2c-7d3e-8f4a-5b6c7d8e9f00";
    const recipients = ["a@example.com", "b@example.com"];
    await expect(deliverTrialReminder({ ...delivery, kind: "day3Tip", recipients, optOutUserIds: { [recipients[0]]: userId, [recipients[1]]: userId } })).resolves.toEqual({ done: false, serverFailed: true });
    expect(mockSendOne).toHaveBeenCalledTimes(1);
    delete process.env.SECRET_ENCRYPTION_KEY;
  });

  it.each([
    ["sent", { success: true }],
    ["possibly delivered", { success: false, notDelivered: false }],
  ] as const)("counts the tip as handled when the first message was %s and the server then fails", async (_label, first) => {
    process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
    try {
      const recipients = ["a@example.com", "b@example.com", "c@example.com"];
      const optOutUserIds = Object.fromEntries(recipients.map((to, i) => [to, `01890f3e-1b2c-7d3e-8f4a-5b6c7d8e9f0${i}`]));
      mockSendOne.mockResolvedValueOnce(first).mockResolvedValueOnce({ success: false, notDelivered: true, serverFailed: true });

      await expect(deliverTrialReminder({ ...delivery, kind: "day3Tip", recipients, optOutUserIds })).resolves.toEqual({ done: true, serverFailed: true });
      expect(mockSendOne.mock.calls.map(([message]) => message.to)).toEqual(recipients.slice(0, 2));
    } finally {
      delete process.env.SECRET_ENCRYPTION_KEY;
    }
  });

  it("sends each person their own unsubscribe link and header when the tip carries one", async () => {
    process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
    mockSendOne.mockResolvedValue({ success: true });
    const userId = "01890f3e-1b2c-7d3e-8f4a-5b6c7d8e9f00";
    await expect(deliverTrialReminder({ ...delivery, kind: "day3Tip", optOutUserIds: { "owner@example.com": userId } })).resolves.toEqual({ done: true, serverFailed: false });
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockRender.mock.lastCall[0].unsubscribeUrl).toContain(`/email/unsubscribe/${userId}.`);
    expect(mockSendOne.mock.lastCall[0].headers["List-Unsubscribe"]).toContain(`/api/email/unsubscribe/${userId}.`);
    expect(mockSendOne.mock.lastCall[0].replyTo).toBe("hello@supercheck.io");
    mockRender.mockClear();
    mockSendOne.mockClear();
    const other = "01890f3e-1b2c-7d3e-8f4a-5b6c7d8e9f01";
    await deliverTrialReminder({ ...delivery, kind: "day3Tip", recipients: ["owner@example.com", "admin@example.com"], optOutUserIds: { "owner@example.com": userId, "admin@example.com": other } });
    [userId, other].forEach((id, i) => {
      expect(mockRender.mock.calls[i][0].unsubscribeUrl).toContain(`/email/unsubscribe/${id}.`);
      expect(mockSendOne.mock.calls[i][0].headers["List-Unsubscribe"]).toContain(`/api/email/unsubscribe/${id}.`);
    });
    for (const notDelivered of [true, false]) {
      mockSendOne.mockResolvedValue({ success: false, notDelivered });
      await expect(deliverTrialReminder({ ...delivery, kind: "day3Tip", optOutUserIds: { "owner@example.com": userId } })).resolves.toMatchObject({ done: !notDelivered });
    }
    delete process.env.SECRET_ENCRYPTION_KEY;
  });
});
