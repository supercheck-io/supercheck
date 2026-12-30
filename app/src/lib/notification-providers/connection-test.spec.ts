/** @jest-environment node */
const fetchPublicEndpoint = jest.fn();
jest.mock("@/lib/sre/connectors/pinned-fetch", () => ({
  fetchPublicEndpoint: (...a: unknown[]) => fetchPublicEndpoint(...a),
  fetchChannelWebhookEndpoint: jest.fn(),
}));

import { testDiscordConnection, testSlackConnection, testTelegramConnection } from "./connection-test";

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
