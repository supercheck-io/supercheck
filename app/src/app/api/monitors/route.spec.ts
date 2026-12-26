/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: jest.fn(() => false),
}));
jest.mock("@/lib/session-security", () => ({
  checkMonitorApiRateLimit: jest.fn(async () => ({ allowed: true })),
}));
jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {
    constructor(
      message: string,
      readonly reason: string,
    ) {
      super(message);
      this.name = "SubscriptionAccessDeniedError";
    }
  }
  return {
    subscriptionService: {
      blockUntilSubscribed: jest.fn(),
      requireValidPolarCustomer: jest.fn(),
    },
    SubscriptionAccessDeniedError,
  };
});
jest.mock("@/utils/db", () => ({ db: {} }));
const updateMonitorHandler = jest.fn();
jest.mock("@/lib/monitor-service", () => ({
  ...jest.requireActual("@/lib/monitor-service"),
  updateMonitorHandler: (...args: unknown[]) => updateMonitorHandler(...args),
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(() => true),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
// Trial interval enforcement reads the database; these tests are about request validation.
jest.mock("@/lib/execution/trial-interval-response", () => ({
  trialIntervalErrorResponse: jest.fn().mockResolvedValue(null),
  monitorResumeBlockedResponse: jest.fn().mockResolvedValue(null),
  freeMonitorErrorResponse: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/sre/connectors/endpoint-policy", () => ({
  lookupBounded: jest.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));
import { POST, PUT } from "./route";
import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

const { requireAuthContext } = jest.requireMock("@/lib/auth-context") as {
  requireAuthContext: jest.Mock;
};
const { subscriptionService } = jest.requireMock(
  "@/lib/services/subscription-service",
) as {
  subscriptionService: {
    blockUntilSubscribed: jest.Mock;
    requireValidPolarCustomer: jest.Mock;
  };
};

const request = () =>
  new NextRequest("http://localhost/api/monitors", {
    method: "POST",
    body: JSON.stringify({
      name: "m",
      target: "https://example.com",
      type: "http_request",
    }),
    headers: { "content-type": "application/json" },
  });

describe("POST /api/monitors paywall", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      project: { id: "project-1", name: "Project" },
      isCliAuth: false,
    });
  });

  it.each([
    "subscription_required",
    "polar_customer_missing",
    "polar_customer_invalid",
  ] as const)("returns 402 with code %s instead of 500", async (reason) => {
    subscriptionService.blockUntilSubscribed.mockRejectedValue(
      new SubscriptionAccessDeniedError("Subscription required", reason),
    );
    const response = await POST(request());
    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toEqual({
      error: "Subscription required",
      code: reason,
    });
  });

  it("also maps an invalid billing customer to 402", async () => {
    subscriptionService.requireValidPolarCustomer.mockRejectedValue(
      new SubscriptionAccessDeniedError(
        "Billing customer invalid",
        "polar_customer_invalid",
      ),
    );
    const response = await POST(request());
    expect(response.status).toBe(402);
  });
});

describe("POST /api/monitors synthetic monitor test id", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The paywall tests above leave a rejecting implementation behind.
    subscriptionService.blockUntilSubscribed.mockReset();
    subscriptionService.requireValidPolarCustomer.mockReset();
    requireAuthContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      project: { id: "project-1", name: "Project" },
      isCliAuth: false,
    });
  });

  // `db` is an empty object here, so reaching the test lookup would throw and answer 500.
  it.each<unknown>([
    "not-a-uuid",
    "123",
    "00000000-0000-0000-0000-00000000000g",
    123,
    // String() of these is a valid-looking uuid, but the array itself would reach the uuid column.
    ["00000000-0000-4000-8000-000000000001"],
    [["00000000-0000-4000-8000-000000000001"]],
    { toString: "x" },
  ])(
    "answers 400 for config.testId %j before looking the test up",
    async (testId) => {
      const response = await POST(
        new NextRequest("http://localhost/api/monitors", {
          method: "POST",
          body: JSON.stringify({ name: "m", type: "synthetic_test", config: { testId } }),
          headers: { "content-type": "application/json" },
        }),
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "Invalid monitor configuration",
        details: "config.testId must be a valid test ID for synthetic monitors",
      });
    },
  );
});


describe("monitor write validation answers 400, never 500", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      project: { id: "project-1", name: "Project" },
      isCliAuth: true,
    });
  });

  it.each<unknown>(["eu", { a: 1 }, [5], Array.from({ length: 51 }, (_, i) => `r${i}`)])(
    "POST rejects config.locationConfig.locations %j",
    async (locations) => {
      const response = await POST(
        new NextRequest("http://localhost/api/monitors", {
          method: "POST",
          body: JSON.stringify({ name: "m", type: "http_request", target: "https://example.com", config: { locationConfig: { enabled: true, locations } } }),
          headers: { "content-type": "application/json" },
        }),
      );
      expect(response.status).toBe(400);
    },
  );

  it.each([
    [{ enabled: "yes" }],
    [{ description: 5 }],
    [{ enabled: 1 }],
  ])("collection PUT rejects the field values %j like PUT /api/monitors/[id]", async (fields) => {
    const response = await PUT(
      new NextRequest("http://localhost/api/monitors", {
        method: "PUT",
        body: JSON.stringify({ id: "00000000-0000-4000-8000-000000000001", ...fields }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "Invalid input" });
  });
});

describe("collection PUT on a website monitor with SSL Check and an http:// target", () => {
  const { db } = jest.requireMock("@/utils/db") as { db: { select?: unknown } };
  const id = "00000000-0000-4000-8000-000000000001";
  const store = (target: string, enableSslCheck: boolean, type = "website") => {
    const row = { projectId: "project-1", organizationId: "org-1", type, frequencyMinutes: 5, status: "up", alertConfig: null, target, config: { enableSslCheck } };
    db.select = () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) });
  };
  const put = (fields: object) =>
    PUT(new NextRequest("http://localhost/api/monitors", { method: "PUT", body: JSON.stringify({ id, ...fields }), headers: { "content-type": "application/json" } }));
  beforeEach(() => {
    updateMonitorHandler.mockReset().mockResolvedValue({ id, type: "website", target: "http://example.com", config: { enableSslCheck: true } });
    requireAuthContext.mockResolvedValue({ userId: "user-1", organizationId: "org-1", project: { id: "project-1", name: "Project" }, isCliAuth: true });
  });
  afterEach(() => { delete db.select; });

  it("keeps a monitor already saved that way editable", async () => {
    store("http://example.com", true);
    expect((await put({ name: "Renamed" })).status).toBe(200);
    expect((await put({ target: "http://example.com", config: { enableSslCheck: true } })).status).toBe(200);
    expect(updateMonitorHandler).toHaveBeenCalledTimes(2);
  });

  it("turns SSL Check on only while the stored target is the one it checked", async () => {
    store("https://example.com", false);
    expect((await put({ config: { enableSslCheck: true } })).status).toBe(200);
    expect(updateMonitorHandler.mock.calls[0][2]).toMatchObject({ expectSecretState: { target: "https://example.com", config: { enableSslCheck: false } } });
  });

  it("makes another type a website with SSL Check on only while the stored target is the one it checked", async () => {
    store("https://example.com", false, "http_request");
    expect((await put({ type: "website", config: { enableSslCheck: true } })).status).toBe(200);
    expect(updateMonitorHandler.mock.calls[0][2]).toMatchObject({ expectSecretState: { target: "https://example.com" } });
  });

  it("refuses an update that creates the combination", async () => {
    store("http://example.com", false);
    const turnedOn = await put({ config: { enableSslCheck: true } });
    store("https://example.com", true);
    const moved = await put({ target: "http://example.com" });
    for (const response of [turnedOn, moved]) {
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ details: expect.stringContaining("needs an https:// target") });
    }
    expect(updateMonitorHandler).not.toHaveBeenCalled();
  });
});
