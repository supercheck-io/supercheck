/** @jest-environment node */

import { NextRequest } from "next/server";

jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/name-conflict", () => ({ duplicateNameError: async () => null }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: jest.fn(() => false),
  authErrorStatus: () => 401,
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
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
}));

import { GET, POST } from "./route";
import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

const { requireAuthContext } = jest.requireMock("@/lib/auth-context") as {
  requireAuthContext: jest.Mock;
};
const { subscriptionService } = jest.requireMock(
  "@/lib/services/subscription-service",
) as { subscriptionService: { blockUntilSubscribed: jest.Mock } };

describe("POST /api/tests", () => {
  it("returns 402 when subscription access is denied", async () => {
    requireAuthContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      project: { id: "project-1", name: "Project" },
      isCliAuth: false,
    });
    subscriptionService.blockUntilSubscribed.mockRejectedValue(
      new SubscriptionAccessDeniedError(
        "An active subscription is required",
        "subscription_required",
      ),
    );

    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title: "Smoke test" }),
        headers: { "content-type": "application/json" },
      }),
    );

    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toEqual({
      error: "An active subscription is required",
      code: "subscription_required",
    });
  });
});

describe("test priority validation", () => {
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as {
    checkPermissionWithContext: jest.Mock;
  };
  beforeEach(() => {
    requireAuthContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      project: { id: "project-1", name: "Project" },
      isCliAuth: true,
    });
    subscriptionService.blockUntilSubscribed.mockResolvedValue(undefined);
    checkPermissionWithContext.mockReturnValue(true);
  });

  // The database mock has no query methods, so reaching a query would fail the request with 500.
  it.each(["", "urgent", "HIGH"])("GET rejects the priority filter %p before querying", async (priority) => {
    const response = await GET(new NextRequest(`http://localhost/api/tests?priority=${priority}`));
    expect(response.status).toBe(400);
  });

  it.each(["{not json", "null", "[]", '"x"'])("POST answers 400, not 500, for the body %s", async (raw) => {
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: raw,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(400);
  });

  it("POST rejects an unknown priority before writing", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title: "Checkout", priority: "critical" }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(400);
  });

  it.each(["   ", "\t\n"])("POST rejects a title of white space only (%j)", async (title) => {
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Test title is required");
  });

  it("POST rejects a title over 255 characters with 400 instead of a DB error", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title: "x".repeat(256) }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("255");
  });

  it("POST rejects a description over 1000 characters with the PUT message", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title: "Checkout", description: "x".repeat(1001) }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      "Description must be a string up to 1000 characters",
    );
  });

  it("POST answers 409 with the friendly message when a concurrent save wins the unique index", async () => {
    const { db } = jest.requireMock("@/utils/db") as { db: Record<string, unknown> };
    const violation = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "tests_project_lower_title_idx" });
    db.insert = () => ({ values: () => ({ returning: () => Promise.reject(violation) }) });
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title: " Checkout ", type: "browser", script: "test('a', async () => {});" }),
        headers: { "content-type": "application/json" },
      }),
    );
    delete db.insert;
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('A test named "Checkout" already exists in this project. Choose a different name.');
  });

  it("POST answers 409, not 401, when the losing title is itself an authentication phrase", async () => {
    const { isAuthError } = jest.requireMock("@/lib/auth-context") as { isAuthError: jest.Mock };
    // Same message matching as the real isAuthError.
    isAuthError.mockImplementationOnce((e: Error) => e.message.toLowerCase().includes("authentication required"));
    const { db } = jest.requireMock("@/utils/db") as { db: Record<string, unknown> };
    const violation = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "tests_project_lower_title_idx" });
    db.insert = () => ({ values: () => ({ returning: () => Promise.reject(violation) }) });
    const response = await POST(
      new NextRequest("http://localhost/api/tests", {
        method: "POST",
        body: JSON.stringify({ title: "Authentication required", type: "browser", script: "test('a', async () => {});" }),
        headers: { "content-type": "application/json" },
      }),
    );
    delete db.insert;
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('A test named "Authentication required" already exists in this project. Choose a different name.');
  });
});
