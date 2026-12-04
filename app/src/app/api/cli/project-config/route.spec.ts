/** @jest-environment node */

jest.mock("@/lib/auth-context", () => {
  class AuthError extends Error {
    readonly status: 401 | 403;
    constructor(message: string, status: 401 | 403 = 401) {
      super(message);
      this.name = "AuthError";
      this.status = status;
    }
  }
  return {
    AuthError,
    requireAuthContext: jest.fn(),
    isAuthError: (error: unknown) => error instanceof AuthError,
    authErrorStatus: (error: unknown) =>
      error instanceof AuthError ? error.status : 401,
  };
});
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
}));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: jest.fn(),
  encryptNotificationProviderConfig: jest.fn(),
}));
jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({ error: jest.fn() }),
}));
jest.mock("@/lib/cli/project-config", () => ({
  buildCliProjectConfigSnapshot: jest.fn(),
}));

import { db } from "@/utils/db";
import {
  notificationProviders,
  sreIntegrationBindingServices,
  sreIntegrationBindings,
} from "@/db/schema";
import { AuthError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { buildCliProjectConfigSnapshot } from "@/lib/cli/project-config";
import { GET } from "./route";

const authCtx = {
  userId: "user-1",
  organizationId: "org-1",
  organizationName: "Acme",
  organizationSlug: "acme",
  project: { id: "project-1", name: "Checkout", slug: "checkout" },
};

const providerRows = [
  {
    id: "provider-1",
    name: "Ops email",
    type: "email",
    config: { ciphertext: "encrypted" },
    isEnabled: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  },
];
const bindingRows = [
  {
    id: "binding-1",
    integrationKey: "pagerduty",
    correlationStrategy: "dedup_key",
    enabled: true,
    notificationProviderId: "provider-1",
    externalConnectorId: "connector-1",
    externalConnectorName: "PagerDuty",
    externalConnectorType: "pagerduty",
    externalConnectorStatus: "active",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  },
];
const serviceRows = [{ bindingId: "binding-1", serviceId: "service-1" }];

const snapshot = {
  schemaVersion: 1,
  generatedAt: "2026-01-01T00:00:00.000Z",
  notificationProviders: [{ id: "provider-1", configSummary: { emails: "a***@b.com" } }],
  sreIntegrationBindings: [{ id: "binding-1", serviceIds: ["service-1"] }],
};

beforeEach(() => {
  jest.clearAllMocks();
  (requireAuthContext as jest.Mock).mockResolvedValue(authCtx);
  (checkPermissionWithContext as jest.Mock).mockReturnValue(true);
  (decryptNotificationProviderConfig as jest.Mock).mockReturnValue({
    emails: "ops@example.com",
  });
  (buildCliProjectConfigSnapshot as jest.Mock).mockReturnValue(snapshot);
  (db.select as jest.Mock).mockImplementation(() => ({
    from: (table: unknown) => {
      if (table === notificationProviders) {
        return { where: () => ({ orderBy: async () => providerRows }) };
      }
      if (table === sreIntegrationBindings) {
        return {
          innerJoin: () => ({ where: () => ({ orderBy: async () => bindingRows }) }),
        };
      }
      if (table === sreIntegrationBindingServices) {
        return { where: () => ({ orderBy: async () => serviceRows }) };
      }
      throw new Error(`Unexpected table ${String(table)}`);
    },
  }));
});

describe("GET /api/cli/project-config", () => {
  it("returns 401 when authentication fails", async () => {
    (requireAuthContext as jest.Mock).mockRejectedValue(
      new AuthError("Authentication required"),
    );
    const response = await GET();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 403 without querying when notification view is denied", async () => {
    (checkPermissionWithContext as jest.Mock).mockImplementation(
      (resource: string) => resource !== "notification",
    );
    const response = await GET();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Insufficient permissions" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 403 without querying when SRE connector view is denied", async () => {
    (checkPermissionWithContext as jest.Mock).mockImplementation(
      (resource: string) => resource !== "sre_connector",
    );
    const response = await GET();
    expect(response.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns the redacted snapshot with a no-store cache header", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(snapshot);
    expect(decryptNotificationProviderConfig).toHaveBeenCalledWith(
      { ciphertext: "encrypted" },
      "project-1",
    );
    expect(buildCliProjectConfigSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        organization: { id: "org-1", name: "Acme", slug: "acme" },
        project: { id: "project-1", name: "Checkout", slug: "checkout" },
        notificationProviders: [
          expect.objectContaining({
            id: "provider-1",
            name: "Ops email",
            type: "email",
            isEnabled: true,
            config: { emails: "ops@example.com" },
          }),
        ],
        sreIntegrationBindings: [
          expect.objectContaining({ id: "binding-1", serviceIds: ["service-1"] }),
        ],
      }),
    );
  });

  it("skips the service lookup when there are no bindings", async () => {
    (db.select as jest.Mock).mockImplementation(() => ({
      from: (table: unknown) => {
        if (table === notificationProviders) {
          return { where: () => ({ orderBy: async () => providerRows }) };
        }
        if (table === sreIntegrationBindings) {
          return {
            innerJoin: () => ({ where: () => ({ orderBy: async () => [] }) }),
          };
        }
        if (table === sreIntegrationBindingServices) {
          throw new Error("service lookup should be skipped");
        }
        throw new Error(`Unexpected table ${String(table)}`);
      },
    }));

    const response = await GET();
    expect(response.status).toBe(200);
    expect(buildCliProjectConfigSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ sreIntegrationBindings: [] }),
    );
  });

  it("returns a generic 500 without leaking query error detail", async () => {
    (db.select as jest.Mock).mockImplementation(() => {
      throw new Error("relation notification_providers does not exist");
    });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Failed to build project config snapshot",
    });
  });
});
