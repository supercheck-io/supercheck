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
jest.mock("@/lib/deletion/org-state", () => ({
  permissionDeniedResponse: jest.fn(async (_org: unknown, message: string) =>
    Response.json({ error: message }, { status: 403 }),
  ),
}));
jest.mock("@/lib/security/same-origin", () => ({
  requireSessionSameOrigin: jest.fn(() => null),
}));
jest.mock("@/utils/db", () => ({
  db: { select: jest.fn(), transaction: jest.fn() },
}));
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: jest.fn((config: unknown) => config),
  encryptNotificationProviderConfig: jest.fn(() => ({ ciphertext: "encrypted" })),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({ error: jest.fn() }),
}));

import { NextRequest } from "next/server";
import { db } from "@/utils/db";
import {
  externalConnectorServices,
  externalConnectors,
  notificationProviders,
  sreIntegrationBindings,
} from "@/db/schema";
import { AuthError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { encryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { logAuditEvent } from "@/lib/audit-logger";
import { POST } from "./route";

const authCtx = {
  userId: "user-1",
  organizationId: "org-1",
  project: { id: "project-1", name: "Checkout" },
  isCliAuth: true,
};

const deployBody = (overrides: Record<string, unknown> = {}) => ({
  mode: "dry_run",
  notificationProviders: [
    {
      name: "Ops email",
      type: "email",
      enabled: true,
      config: { emails: "ops@example.com" },
    },
  ],
  ...overrides,
});

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/cli/project-config/deploy", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );

const selectRowsByTable = (rows: Record<string, unknown>) => {
  (db.select as jest.Mock).mockImplementation(() => ({
    from: (table: unknown) => ({
      where: async () => {
        if (table === notificationProviders) return rows.notificationProviders ?? [];
        if (table === sreIntegrationBindings) return rows.sreIntegrationBindings ?? [];
        if (table === externalConnectors) return rows.externalConnectors ?? [];
        if (table === externalConnectorServices) return rows.externalConnectorServices ?? [];
        throw new Error(`Unexpected table ${String(table)}`);
      },
    }),
  }));
};

describe("POST /api/cli/project-config/deploy", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireAuthContext as jest.Mock).mockResolvedValue(authCtx);
    (checkPermissionWithContext as jest.Mock).mockReturnValue(true);
    (requireSessionSameOrigin as jest.Mock).mockReturnValue(null);
    selectRowsByTable({});
    (db.transaction as jest.Mock).mockReset();
  });

  it("returns 401 when authentication fails", async () => {
    (requireAuthContext as jest.Mock).mockRejectedValue(
      new AuthError("Authentication required"),
    );
    const response = await post(deployBody());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("preserves a 403 from an authenticated but scoped-out caller", async () => {
    (requireAuthContext as jest.Mock).mockRejectedValue(
      new AuthError("Project access denied", 403),
    );
    const response = await post(deployBody());
    expect(response.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("rejects cross-origin session writes before reading the body", async () => {
    (requireSessionSameOrigin as jest.Mock).mockReturnValue(
      Response.json({ error: "Cross-origin request is not allowed" }, { status: 403 }),
    );
    const response = await post(deployBody());
    expect(response.status).toBe(403);
    expect(requireSessionSameOrigin).toHaveBeenCalledWith(expect.anything(), true);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 403 when update or configure permission is missing", async () => {
    (checkPermissionWithContext as jest.Mock).mockImplementation(
      (resource: string, action: string) =>
        !(resource === "notification" && action === "update"),
    );
    const response = await post(deployBody());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Insufficient permissions" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("requires create permission when the payload creates a provider", async () => {
    (checkPermissionWithContext as jest.Mock).mockImplementation(
      (_resource: string, action: string) => action !== "create",
    );
    const response = await post(deployBody());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Insufficient permissions to create notification providers",
    });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 400 for malformed JSON", async () => {
    const response = await post("{not json");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body" });
  });

  it("returns 400 for a non-object body", async () => {
    const response = await post([]);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Request body must be a JSON object" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("rejects redacted pull snapshots", async () => {
    const response = await post(deployBody({ schemaVersion: 1 }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.errors[0].message).toContain("Redacted project-config snapshots");
  });

  it("returns 400 when a referenced provider does not exist in the project", async () => {
    const response = await post(
      deployBody({
        notificationProviders: [
          {
            id: "missing-provider",
            name: "Ops email",
            type: "email",
            config: { emails: "ops@example.com" },
          },
        ],
      }),
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.errors).toEqual([
      {
        path: "$.notificationProviders[0].id",
        message: "Notification provider not found.",
      },
    ]);
  });

  describe("a connector binding", () => {
    const provider = { id: "provider-1", type: "webhook", isEnabled: true, config: { preset: "pagerduty" } };
    const connector = { id: "connector-1", type: "pagerduty", status: "active" };
    const binding = {
      id: "binding-1",
      integrationKey: "pagerduty",
      correlationStrategy: "dedup_key",
      enabled: false,
      notificationProviderId: provider.id,
      externalConnectorId: connector.id,
      serviceIds: ["service-1"],
    };
    const apply = (sent: object, stored: object) => {
      selectRowsByTable({
        notificationProviders: [provider],
        externalConnectors: [connector],
        sreIntegrationBindings: [{ id: binding.id }],
        externalConnectorServices: [{ connectorId: connector.id, serviceId: "service-1" }],
        ...stored,
      });
      (db.transaction as jest.Mock).mockResolvedValue({ notificationProviders: [], sreIntegrationBindings: [] });
      return post({ mode: "apply", sreIntegrationBindings: [{ ...binding, ...sent }] });
    };

    it("is applied when everything it refers to exists and matches", async () => {
      expect((await apply({}, {})).status).toBe(200);
      expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["an unknown binding", { id: "binding-2" }, {}, "id"],
      ["an unknown provider", { notificationProviderId: "provider-2" }, {}, "notificationProviderId"],
      ["a disabled provider", {}, { notificationProviders: [{ ...provider, isEnabled: false }] }, "notificationProviderId"],
      ["an unknown connector", { externalConnectorId: "connector-2" }, {}, "externalConnectorId"],
      ["a disabled connector", {}, { externalConnectors: [{ ...connector, status: "disabled" }] }, "externalConnectorId"],
      ["a key that is not its provider's", { integrationKey: "splunk_on_call" }, { externalConnectors: [{ ...connector, type: "splunk" }] }, "integrationKey"],
      ["a connector of another type", {}, { externalConnectors: [{ ...connector, type: "splunk" }] }, "externalConnectorId"],
      ["a service the connector does not cover", { serviceIds: ["service-1", "service-2"] }, {}, "serviceIds"],
    ])("with %s answers 400 and applies nothing", async (_name, sent, stored, field) => {
      const response = await apply(sent, stored);
      expect(response.status).toBe(400);
      const { errors } = await response.json();
      expect(errors.map((error: { path: string }) => error.path)).toEqual([`$.sreIntegrationBindings[0].${field}`]);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  it("validates a dry run without writing anything", async () => {
    const response = await post(deployBody());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({
      success: true,
      mode: "dry_run",
      plan: {
        mode: "dry_run",
        notificationProviders: [
          {
            index: 0,
            id: null,
            name: "Ops email",
            type: "email",
            enabled: true,
            action: "create",
            configFieldNames: ["emails"],
          },
        ],
        sreIntegrationBindings: [],
      },
    });
    expect(body.warnings).toContain(
      "Dry-run only: no notification providers or SRE bindings were modified.",
    );
    expect(db.transaction).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("applies a provider create inside a transaction and audits it", async () => {
    const tx = {
      insert: jest.fn(() => ({
        values: jest.fn(() => ({
          returning: jest.fn(async () => [{ id: "new-provider" }]),
        })),
      })),
      update: jest.fn(),
      delete: jest.fn(),
    };
    (db.transaction as jest.Mock).mockImplementation(
      async (callback: (transaction: unknown) => unknown) => callback(tx),
    );

    const response = await post(deployBody({ mode: "apply" }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      success: true,
      mode: "apply",
      applied: {
        notificationProviders: [
          {
            index: 0,
            id: "new-provider",
            action: "created",
            name: "Ops email",
            type: "email",
          },
        ],
        sreIntegrationBindings: [],
      },
    });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(encryptNotificationProviderConfig).toHaveBeenCalledWith(
      { emails: "ops@example.com" },
      "project-1",
    );
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cli_project_config_applied",
        organizationId: "org-1",
        userId: "user-1",
        success: true,
      }),
    );
  });

  it("returns a generic 500 without leaking the underlying error", async () => {
    (db.select as jest.Mock).mockImplementation(() => {
      throw new Error("password authentication failed for user supercheck");
    });
    const response = await post(
      deployBody({
        notificationProviders: [
          {
            id: "provider-1",
            name: "Ops email",
            type: "email",
            config: { emails: "ops@example.com" },
          },
        ],
      }),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Failed to validate project config deploy",
    });
  });
});
