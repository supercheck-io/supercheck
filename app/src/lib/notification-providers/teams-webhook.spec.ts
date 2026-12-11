/** @jest-environment node */

const mockFetch = jest.fn();

jest.mock("@/lib/sre/connectors/pinned-fetch", () => ({
  fetchPublicEndpoint: (...args: unknown[]) => mockFetch(...args),
  fetchChannelWebhookEndpoint: jest.fn(),
}));

import { testTeamsConnection } from "@/lib/notification-providers/connection-test";

const response = (status: number, body = "", proxyError?: string) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 202 ? "Accepted" : "OK",
  headers: { get: (name: string) => (name.toLowerCase() === "x-proxyerrormessage" ? proxyError ?? null : null) },
  text: async () => body,
});

const config = { teamsWebhookUrl: "https://example.webhook.office.com/webhookb2/abc" } as never;

describe("Microsoft Teams connection test", () => {
  it("fails a 200 carrying x-proxyerrormessage (a webhook that does not exist)", async () => {
    mockFetch.mockResolvedValue(response(200, "", "The network is busy."));
    const body = await (await testTeamsConnection(config)).json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("check the webhook URL");
  });

  it("fails a 200 whose body reports a failed delivery", async () => {
    mockFetch.mockResolvedValue(response(200, "Webhook message delivery failed with error: Microsoft Teams endpoint returned HTTP error 410 with ContextId tcid=0"));
    const body = await (await testTeamsConnection(config)).json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("check the webhook URL");
  });

  it("passes a real webhook's 200 + \"1\" and a Workflows 202", async () => {
    mockFetch.mockResolvedValueOnce(response(200, "1"));
    expect(await (await testTeamsConnection(config)).json()).toMatchObject({ success: true });
    mockFetch.mockResolvedValueOnce(response(202, ""));
    expect(await (await testTeamsConnection(config)).json()).toMatchObject({ success: true });
  });
});
