/** @jest-environment node */
const fetchPublicEndpoint = jest.fn();
jest.mock("@/lib/sre/connectors/pinned-fetch", () => ({
  fetchPublicEndpoint: (...a: unknown[]) => fetchPublicEndpoint(...a),
  fetchChannelWebhookEndpoint: jest.fn(),
}));

const mockSendMany = jest.fn();
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmailToMultiple: (...a: unknown[]) => mockSendMany(...a) }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderTestEmail: async () => ({ subject: "s", html: "h", text: "t" }) }));
jest.mock("@/lib/api-key-rate-limiter", () => ({ apiKeyRateLimiter: { checkAndIncrement: async () => ({ allowed: true }) }, createRateLimitHeaders: () => ({}) }));
const members = ["ada@acme.io", "bo@acme.io"];
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => members.map((email) => ({ email })) }) }) }) } }));

import { testEmailConnection, testDiscordConnection, testSlackConnection, testTelegramConnection } from "./connection-test";

beforeEach(() => {
  fetchPublicEndpoint.mockReset().mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
});

// pinned-fetch only aborts when given a signal, so every outbound test call must carry one.
it.each([
  ["slack", () => testSlackConnection({ webhookUrl: "https://hooks.slack.com/services/T/B/x" } as never)],
  ["telegram", () => testTelegramConnection({ botToken: "123456:ABC-def", chatId: "1" } as never)],
  ["discord", () => testDiscordConnection({ discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } as never)],
])("%s connection test sends a timeout signal", async (_n, run) => {
  await run();
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  expect(fetchPublicEndpoint.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
});

it("accepts only a Discord webhook endpoint path, without fetching a bad one", async () => {
  for (const path of ["/api/webhooks/123", "/not-a-webhook"]) {
    const rejected = await testDiscordConnection({ discordWebhookUrl: `https://discord.com${path}` } as never);
    expect(rejected.status).toBe(400);
  }
  expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  expect((await testDiscordConnection({ discordWebhookUrl: "https://discord.com/api/webhooks/1/abc" } as never)).status).toBe(200);
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
});

it("sends the Telegram test to the chat ID without surrounding spaces, as alerts do", async () => {
  await testTelegramConnection({ botToken: "123456:ABC-def", chatId: " -100123 " } as never);
  expect(JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body).chat_id).toBe("-100123");
});

it("names the status when Telegram answers with something other than JSON", async () => {
  fetchPublicEndpoint.mockResolvedValue(new Response("<html>Bad Gateway</html>", { status: 502 }));
  const response = await testTelegramConnection({ botToken: "123456:ABC-def", chatId: "1" } as never);
  expect(await response.json()).toEqual({ success: false, error: "Telegram connection failed: HTTP 502" });
});

it("says why Telegram refused", async () => {
  fetchPublicEndpoint.mockResolvedValue(Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 }));
  const response = await testTelegramConnection({ botToken: "123456:ABC-def", chatId: "1" } as never);
  expect((await response.json()).error).toContain("chat not found");
});

describe("email", () => {
  const test = async (emails: string) => {
    const response = await testEmailConnection({ emails } as never, { userId: "u", organizationId: "o" });
    return { status: response.status, body: await response.json() };
  };

  it.each([
    ["a refused address", { failedAddresses: ["bo@acme.io"], skippedAddresses: [] }],
    ["an address that cannot receive mail", { failedAddresses: [], skippedAddresses: ["bo@acme.io"] }],
  ])("does not count %s as sent", async (_why, result) => {
    mockSendMany.mockResolvedValue({ sentCount: 1, errors: {}, ...result });
    const { status, body } = await test("ada@acme.io, bo@acme.io");
    expect(status).toBe(200);
    expect(body.message).toContain("1/2");
    expect(body.message).toContain("bo@acme.io");
  });

  it("sends nothing to someone outside the organization", async () => {
    mockSendMany.mockReset();
    expect((await test("ada@acme.io, stranger@other.io")).status).toBe(400);
    expect(mockSendMany).not.toHaveBeenCalled();
  });

  it("sends once to an address written twice", async () => {
    mockSendMany.mockResolvedValue({ sentCount: 1, errors: {}, failedAddresses: [], skippedAddresses: [] });
    await test("ada@acme.io, ADA@acme.io");
    expect(mockSendMany.mock.calls.at(-1)![0].recipients).toEqual(["ada@acme.io"]);
  });
});
