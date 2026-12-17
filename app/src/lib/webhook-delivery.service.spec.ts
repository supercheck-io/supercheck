/** @jest-environment node */
jest.mock("@/lib/sre/connectors/pinned-fetch", () => ({
  fetchPublicEndpoint: jest.fn(),
}));

import { fetchPublicEndpoint } from "@/lib/sre/connectors/pinned-fetch";
import { generateWebhookSignature, sendWebhookVerificationChallenge } from "./webhook-delivery.service";

const endpoint = "https://hooks.example.com/supercheck";
const event = {
  type: "supercheck.webhook.verification" as const,
  token: "challenge-token",
  statusPageId: "page-id",
  createdAt: "2026-10-20T00:00:00.000Z",
};

beforeEach(() => jest.clearAllMocks());

it("accepts a 2xx response echoing the token in the verification header", async () => {
  jest.mocked(fetchPublicEndpoint).mockResolvedValue(
    new Response(null, {
      status: 204,
      headers: { "x-supercheck-verification": event.token },
    }),
  );
  await expect(
    sendWebhookVerificationChallenge(endpoint, event),
  ).resolves.toMatchObject({ success: true, statusCode: 204 });
  expect(fetchPublicEndpoint).toHaveBeenCalledWith(
    endpoint,
    expect.objectContaining({ method: "POST", body: JSON.stringify(event) }),
    4096,
  );
});

it("accepts a JSON challenge field", async () => {
  jest.mocked(fetchPublicEndpoint).mockResolvedValue(
    Response.json({ challenge: event.token }),
  );
  await expect(
    sendWebhookVerificationChallenge(endpoint, event),
  ).resolves.toMatchObject({ success: true });
});

it("rejects a 2xx response that does not echo the token", async () => {
  jest.mocked(fetchPublicEndpoint).mockResolvedValue(
    Response.json({ challenge: "someone-elses-token" }),
  );
  const result = await sendWebhookVerificationChallenge(endpoint, event);
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/did not echo/i);
});

it("rejects a non-2xx response", async () => {
  jest
    .mocked(fetchPublicEndpoint)
    .mockResolvedValue(new Response("nope", { status: 500 }));
  await expect(
    sendWebhookVerificationChallenge(endpoint, event),
  ).resolves.toMatchObject({ success: false, statusCode: 500 });
});

it("reports a timeout without throwing", async () => {
  jest
    .mocked(fetchPublicEndpoint)
    .mockRejectedValue(new Error("The operation was aborted due to timeout"));
  await expect(
    sendWebhookVerificationChallenge(endpoint, event),
  ).resolves.toMatchObject({ success: false, error: expect.stringMatching(/timeout/i) });
});

it("rejects unsafe endpoints before making a request", async () => {
  await expect(
    sendWebhookVerificationChallenge("http://127.0.0.1/hook", event),
  ).resolves.toMatchObject({ success: false });
  expect(fetchPublicEndpoint).not.toHaveBeenCalled();
});

describe("challenge signature", () => {
  const withSecret = { ...event, signingSecret: "n".repeat(64) };
  const ok = () => new Response(null, { status: 204, headers: { "x-supercheck-verification": event.token } });
  const headersSent = () => (jest.mocked(fetchPublicEndpoint).mock.calls[0][1] as { headers: Record<string, string> }).headers;

  it("signs a rotation challenge with the current secret: it verifies the old secret and not the new one", async () => {
    jest.mocked(fetchPublicEndpoint).mockResolvedValue(ok());
    await sendWebhookVerificationChallenge(endpoint, withSecret, "o".repeat(64));
    const body = (jest.mocked(fetchPublicEndpoint).mock.calls[0][1] as { body: string }).body;
    expect(headersSent()["X-Webhook-Signature"]).toBe(`sha256=${generateWebhookSignature(body, "o".repeat(64))}`);
    expect(headersSent()["X-Webhook-Signature"]).not.toBe(`sha256=${generateWebhookSignature(body, "n".repeat(64))}`);
  });
  it("sends a first-subscribe challenge unsigned", async () => {
    jest.mocked(fetchPublicEndpoint).mockResolvedValue(ok());
    await sendWebhookVerificationChallenge(endpoint, withSecret);
    expect(headersSent()).not.toHaveProperty("X-Webhook-Signature");
  });
});
