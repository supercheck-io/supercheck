/** @jest-environment node */
import {
  formatEventType,
  generateWebhookSecret,
  generateWebhookTestPayload,
  generateWebhookVerificationToken,
  getHealthBadgeColor,
  getWebhookHealth,
  hashWebhookVerificationToken,
  maskWebhookEndpoint,
  parseWebhookResponse,
  webhookSubscriptionSchema,
  webhookUrlSchema,
} from "./webhook-utils";

describe("webhookUrlSchema", () => {
  it("accepts http and https URLs", () => {
    expect(webhookUrlSchema.safeParse("https://example.com/hook").success).toBe(true);
    expect(webhookUrlSchema.safeParse("http://example.com/hook").success).toBe(true);
  });

  it("rejects non-http(s) URLs", () => {
    expect(webhookUrlSchema.safeParse("ftp://example.com/hook").success).toBe(false);
    expect(webhookUrlSchema.safeParse("not a url").success).toBe(false);
  });

  it("rejects localhost and private hosts only in production", () => {
    const previous = process.env.NODE_ENV;
    const setNodeEnv = (value: string) =>
      Object.defineProperty(process.env, "NODE_ENV", {
        value,
        configurable: true,
      });
    try {
      setNodeEnv("test");
      expect(webhookUrlSchema.safeParse("http://localhost:3000/hook").success).toBe(true);

      setNodeEnv("production");
      expect(webhookUrlSchema.safeParse("http://localhost:3000/hook").success).toBe(false);
      expect(webhookUrlSchema.safeParse("http://127.0.0.1/hook").success).toBe(false);
      expect(webhookUrlSchema.safeParse("http://192.168.1.10/hook").success).toBe(false);
      expect(webhookUrlSchema.safeParse("https://example.com/hook").success).toBe(true);
    } finally {
      Object.defineProperty(process.env, "NODE_ENV", {
        value: previous,
        configurable: true,
      });
    }
  });
});

describe("webhookSubscriptionSchema", () => {
  it("applies delivery defaults", () => {
    const parsed = webhookSubscriptionSchema.parse({ endpoint: "https://example.com/hook" });
    expect(parsed.active).toBe(true);
    expect(parsed.retryStrategy).toBe("exponential");
    expect(parsed.events).toEqual([
      "incident.created",
      "incident.updated",
      "incident.resolved",
    ]);
  });

  it("accepts explicit values and uuid component filters", () => {
    const parsed = webhookSubscriptionSchema.parse({
      endpoint: "https://example.com/hook",
      description: "ops",
      active: false,
      events: ["incident.resolved"],
      componentIds: ["00000000-0000-4000-8000-000000000001"],
      retryStrategy: "none",
    });
    expect(parsed.active).toBe(false);
    expect(parsed.events).toEqual(["incident.resolved"]);
    expect(parsed.retryStrategy).toBe("none");
  });

  it("rejects an empty event list, unknown events and non-uuid component ids", () => {
    expect(
      webhookSubscriptionSchema.safeParse({
        endpoint: "https://example.com/hook",
        events: [],
      }).success,
    ).toBe(false);
    expect(
      webhookSubscriptionSchema.safeParse({
        endpoint: "https://example.com/hook",
        events: ["incident.created", "unknown.event"],
      }).success,
    ).toBe(false);
    expect(
      webhookSubscriptionSchema.safeParse({
        endpoint: "https://example.com/hook",
        componentIds: ["not-a-uuid"],
      }).success,
    ).toBe(false);
  });

  it("caps the description at 500 characters", () => {
    expect(
      webhookSubscriptionSchema.safeParse({
        endpoint: "https://example.com/hook",
        description: "a".repeat(500),
      }).success,
    ).toBe(true);
    expect(
      webhookSubscriptionSchema.safeParse({
        endpoint: "https://example.com/hook",
        description: "a".repeat(501),
      }).success,
    ).toBe(false);
  });
});

describe("secret generation", () => {
  it("returns 32 random bytes as hex and never repeats", () => {
    const first = generateWebhookSecret();
    const second = generateWebhookSecret();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
  });

  it("hashWebhookVerificationToken is a stable sha256 digest", () => {
    const token = generateWebhookVerificationToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(hashWebhookVerificationToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashWebhookVerificationToken(token)).toBe(
      hashWebhookVerificationToken(token),
    );
    expect(hashWebhookVerificationToken(token)).not.toBe(
      hashWebhookVerificationToken(generateWebhookVerificationToken()),
    );
  });
});

describe("maskWebhookEndpoint", () => {
  it("hides credentials, query strings and long paths", () => {
    expect(
      maskWebhookEndpoint("https://user:pass@example.com/hook?token=secret"),
    ).toBe("https://example.com/hook");
    const longPath = maskWebhookEndpoint(
      `https://example.com/${"a".repeat(80)}?token=secret`,
    );
    expect(longPath).toBe(`https://example.com/${"a".repeat(46)}...`);
    expect(longPath).not.toContain("secret");
  });

  it("returns unparseable endpoints unchanged", () => {
    expect(maskWebhookEndpoint("not a url")).toBe("not a url");
  });
});

describe("getWebhookHealth", () => {
  it.each([
    [0, 0, "healthy"],
    [0, 10, "healthy"],
    [2, 10, "healthy"],
    [3, 10, "degraded"],
    [5, 10, "degraded"],
    [6, 10, "unhealthy"],
    [10, 10, "unhealthy"],
  ] as const)("%i failures of %i attempts is %s", (failures, attempts, expected) => {
    expect(getWebhookHealth(failures, attempts)).toBe(expected);
  });
});

describe("getHealthBadgeColor", () => {
  it("maps every health state to a badge class", () => {
    expect(getHealthBadgeColor("healthy")).toContain("green");
    expect(getHealthBadgeColor("degraded")).toContain("yellow");
    expect(getHealthBadgeColor("unhealthy")).toContain("red");
  });
});

describe("formatEventType", () => {
  it("formats known events and passes unknown events through", () => {
    expect(formatEventType("incident.created")).toBe("Incident Created");
    expect(formatEventType("incident.updated")).toBe("Incident Updated");
    expect(formatEventType("incident.resolved")).toBe("Incident Resolved");
    expect(formatEventType("incident.unknown")).toBe("incident.unknown");
  });
});

describe("generateWebhookTestPayload", () => {
  it("builds a deterministic test incident with an ISO timestamp", () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    try {
      expect(generateWebhookTestPayload("status-page-1")).toEqual({
        type: "incident.created",
        timestamp: "2026-01-02T03:04:05.000Z",
        statusPageId: "status-page-1",
        incident: {
          id: "test-incident-id",
          name: "Test Incident",
          status: "investigating",
          impact: "major",
          body: "This is a test incident to verify your webhook is working correctly.",
        },
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("parseWebhookResponse", () => {
  const response = (status: number, statusText = "") =>
    new Response(null, { status, statusText });

  it("reports success responses", () => {
    expect(parseWebhookResponse(response(204, "No Content"))).toEqual({
      valid: true,
      message: "Success: No Content (204)",
    });
  });

  it("reports server, rate-limit and client errors distinctly", () => {
    expect(parseWebhookResponse(response(500, "Internal Server Error"))).toEqual({
      valid: false,
      message: "Server error: Internal Server Error (500)",
    });
    expect(parseWebhookResponse(response(429, "Too Many Requests"))).toEqual({
      valid: false,
      message: "Rate limited: Try again later (429)",
    });
    expect(parseWebhookResponse(response(404, "Not Found"))).toEqual({
      valid: false,
      message: "Client error: Not Found (404)",
    });
  });

  it("falls back to an unknown message for non-error statuses", () => {
    expect(parseWebhookResponse(response(302, "Found"))).toEqual({
      valid: false,
      message: "Unknown response status",
    });
  });
});
