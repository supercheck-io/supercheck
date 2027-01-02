/**
 * RBAC Middleware Tests
 *
 * Comprehensive test coverage for permission checking and enforcement
 *
 * Test Categories:
 * - Role Retrieval (getUserRole, getUserOrgRole)
 * - Variable Permissions (organization-aware)
 * - Helper Functions
 * - Security (project isolation, organization scope)
 * - Edge Cases (missing data, special characters)
 */

// Mock Next.js server before any imports
jest.mock("@/lib/deletion/org-state", () => ({
  isOrgPendingDeletion: jest.fn().mockResolvedValue(false),
  isProjectDeleted: jest.fn().mockResolvedValue(false),
  OrgPendingDeletionError: class OrgPendingDeletionError extends Error { code = "ORG_PENDING_DELETION"; },
  pendingDeletionResponse: jest.fn(() => ({ status: 403, json: async () => ({ code: "ORG_PENDING_DELETION" }) })),
}));
jest.mock("next/server", () => ({
  NextRequest: jest.fn(),
  NextResponse: {
    json: jest.fn((body, init) => ({
      status: init?.status || 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    })),
  },
}));

// Mock dependencies before imports
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    query: {
      organization: { findFirst: jest.fn() },
    },
  },
}));

jest.mock("@/utils/auth", () => ({
  auth: {
    api: {
      getSession: jest.fn(),
    },
  },
}));

jest.mock("next/headers", () => ({
  headers: jest.fn(),
}));

jest.mock("./permissions", () => ({
  hasPermission: jest.fn().mockReturnValue(true),
  PENDING_DELETION_ALLOWED_ACTIONS: new Set(["view", "export"]),
  Role: {
    SUPER_ADMIN: "SUPER_ADMIN",
    ORG_OWNER: "ORG_OWNER",
    ORG_ADMIN: "ORG_ADMIN",
    PROJECT_ADMIN: "PROJECT_ADMIN",
    PROJECT_EDITOR: "PROJECT_EDITOR",
    PROJECT_VIEWER: "PROJECT_VIEWER",
  },
  statement: {
    organization: {},
    project: {},
    test: {},
    job: {},
    monitor: {},
    variable: {},
    apiKey: {},
    system: {},
  },
}));

jest.mock("./role-normalizer", () => ({
  normalizeRole: jest.fn(),
}));

jest.mock("./super-admin", () => ({
  isSuperAdmin: jest.fn(),
}));

jest.mock("@/lib/audit-logger", () => ({
  logAuditEvent: jest.fn(),
}));

// Import after mocks
import { db } from "@/utils/db";
import { auth } from "@/utils/auth";
import { headers } from "next/headers";
import { NextRequest } from "next/server";
import { logAuditEvent } from "@/lib/audit-logger";
import { Role } from "./permissions";
import { normalizeRole } from "./role-normalizer";
import { isSuperAdmin } from "./super-admin";

import {
  isImpersonatedSession,
  getImpersonationState,
  withRateLimit,
  canCancelRunInProject,
  requireAuth,
  requireSuperAdmin,
  getUserRole,
  getUserOrgRole,
  getUserAssignedProjects,
  buildPermissionContext,
  resolveProjectPermissionContext,
  checkPermissionWithContext,
  getProjectIdFromUrl,
  hasPermission,
  hasPermissionForUser,
  forbiddenOrNotFound,
} from "./middleware";

// Cast mocks - use explicit jest.Mock for deeply nested mocks
const mockAuthGetSession = auth.api.getSession as unknown as jest.Mock;
const mockHeaders = headers as jest.Mock;
const mockNormalizeRole = normalizeRole as jest.Mock;
const mockIsSuperAdmin = isSuperAdmin as jest.Mock;
const mockDbSelect = db.select as jest.Mock;

// Type for NextRequest mock
type MockNextRequest = {
  url: string;
  method: string;
  headers: { get: (name: string) => string | null };
};

describe("RBAC Middleware", () => {
  // Test data fixtures
  const testUserId = "user-test-123";
  const testOrgId = "org-test-456";
  const testProjectId = "project-test-789";

  const mockSession = {
    user: {
      id: testUserId,
      name: "Test User",
      email: "test@example.com",
      image: null,
      role: "project_viewer",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    session: {
      token: "mock-session-token",
    },
  };

  const mockMemberRecord = {
    role: "org_admin",
  };

  beforeEach(() => {
    jest.clearAllMocks();

    // Default mock implementations
    mockHeaders.mockResolvedValue({});
    mockAuthGetSession.mockResolvedValue(mockSession);
    mockIsSuperAdmin.mockResolvedValue(false);
    mockNormalizeRole.mockReturnValue(Role.ORG_ADMIN);

    // Default db mocks
    const mockSelectChain = {
      from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([mockMemberRecord]),
    };
    mockDbSelect.mockReturnValue(mockSelectChain as unknown);
  });

  // ==========================================================================
  // AUTHENTICATION TESTS
  // ==========================================================================

  describe("isImpersonatedSession", () => {
    const rowFor = (row: unknown[] | Error) => {
      const chain = {
        from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        limit: row instanceof Error ? jest.fn().mockRejectedValue(row) : jest.fn().mockResolvedValue(row),
      };
      mockDbSelect.mockReturnValue(chain as unknown);
    };

    it("is false for a normal session, and refuses (true) without a usable session", async () => {
      rowFor([{ impersonatedBy: null }]);
      expect(await isImpersonatedSession()).toBe(false);
      // Signed out or suspended: fail closed so a caller that forgot to authenticate still refuses.
      mockAuthGetSession.mockResolvedValue(null);
      expect(await isImpersonatedSession()).toBe(true);
    });

    it("is true when the session was started by a super admin impersonating the user", async () => {
      rowFor([{ impersonatedBy: "admin-1" }]);
      expect(await isImpersonatedSession()).toBe(true);
    });

    it("fails closed (and logs) when the impersonation state cannot be read", async () => {
      const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      rowFor(new Error("db down"));
      expect(await isImpersonatedSession()).toBe(true);
      expect(await getImpersonationState()).toBe("unknown");
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it("never writes the session token (a query parameter in drizzle errors) to the log", async () => {
      const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      rowFor(new Error("Failed query: select ... where token = $1\nparams: mock-session-token"));
      await isImpersonatedSession();
      expect(JSON.stringify(spy.mock.calls)).not.toContain("mock-session-token");
      spy.mockRestore();
    });

    it("trusts an impersonation flag already present on the auth session", async () => {
      mockAuthGetSession.mockResolvedValue({ ...mockSession, session: { ...mockSession.session, impersonatedBy: "admin-1" } });
      rowFor([{ impersonatedBy: null }]);
      expect(await isImpersonatedSession()).toBe(true);
    });
  });

  describe("Authentication", () => {
    describe("requireAuth", () => {
      describe("Positive Cases", () => {
        it("should return user info when authenticated", async () => {
          const result = await requireAuth();

          expect(result.userId).toBe(testUserId);
          expect(result.user.email).toBe("test@example.com");
        });

        it("should return all user properties", async () => {
          const result = await requireAuth();

          expect(result.user.name).toBe("Test User");
          expect(result.user.emailVerified).toBe(true);
        });
      });

      describe("Negative Cases", () => {
        it("should throw when not authenticated", async () => {
          mockAuthGetSession.mockResolvedValue(null);

          await expect(requireAuth()).rejects.toThrow(
            "Authentication required"
          );
        });

        it("should throw on session error", async () => {
          mockAuthGetSession.mockRejectedValue(new Error("Session error"));

          await expect(requireAuth()).rejects.toThrow("Session error");
        });
      });
    });

    describe("requireSuperAdmin", () => {
      describe("Positive Cases", () => {
        it("should return userId when user is super admin", async () => {
          mockIsSuperAdmin.mockResolvedValue(true);

          const result = await requireSuperAdmin();

          expect(result.userId).toBe(testUserId);
          expect(result.error).toBeUndefined();
        });
      });

      describe("Negative Cases", () => {
        it("should return error when not authenticated", async () => {
          mockAuthGetSession.mockResolvedValue(null);

          const result = await requireSuperAdmin();

          expect(result.userId).toBe("");
          expect(result.error).toBe("Authentication required");
        });

        it("should return error when not super admin", async () => {
          mockIsSuperAdmin.mockResolvedValue(false);

          const result = await requireSuperAdmin();

          expect(result.userId).toBe("");
          expect(result.error).toBe("Super admin privileges required");
        });

        it("should return error on exception", async () => {
          mockAuthGetSession.mockRejectedValue(new Error("Auth error"));

          const result = await requireSuperAdmin();

          expect(result.error).toBe("Authentication failed");
        });
      });

      describe("Security Cases", () => {
        it("should call isSuperAdmin with correct userId", async () => {
          mockIsSuperAdmin.mockResolvedValue(false);

          await requireSuperAdmin();

          expect(mockIsSuperAdmin).toHaveBeenCalledWith(testUserId);
        });
      });
    });
  });

  // ==========================================================================
  // ROLE RETRIEVAL TESTS
  // ==========================================================================

  describe("Role Retrieval", () => {
    describe("getUserRole", () => {
      describe("Positive Cases", () => {
        it("should return SUPER_ADMIN for super admins", async () => {
          mockIsSuperAdmin.mockResolvedValue(true);

          const result = await getUserRole(testUserId);

          expect(result).toBe(Role.SUPER_ADMIN);
        });

        it("should return org role when organizationId provided", async () => {
          mockNormalizeRole.mockReturnValue(Role.ORG_OWNER);

          const result = await getUserRole(testUserId, testOrgId);

          expect(result).toBe(Role.ORG_OWNER);
        });

        it("should return PROJECT_VIEWER as default", async () => {
          mockIsSuperAdmin.mockResolvedValue(false);
          const mockSelectChain = {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([]),
          };
          mockDbSelect.mockReturnValue(mockSelectChain as unknown);

          const result = await getUserRole(testUserId, testOrgId);

          expect(result).toBe(Role.PROJECT_VIEWER);
        });
      });

      describe("Edge Cases", () => {
        it("should check super admin first", async () => {
          mockIsSuperAdmin.mockResolvedValue(true);

          await getUserRole(testUserId, testOrgId);

          // Should not query org role if super admin
          expect(mockIsSuperAdmin).toHaveBeenCalled();
        });

        it("should handle undefined organizationId", async () => {
          mockIsSuperAdmin.mockResolvedValue(false);

          const result = await getUserRole(testUserId);

          expect(result).toBe(Role.PROJECT_VIEWER);
        });
      });
    });

    describe("getUserOrgRole", () => {
      describe("Positive Cases", () => {
        it("should return normalized role from member record", async () => {
          mockNormalizeRole.mockReturnValue(Role.ORG_ADMIN);

          const result = await getUserOrgRole(testUserId, testOrgId);

          expect(result).toBe(Role.ORG_ADMIN);
          expect(mockNormalizeRole).toHaveBeenCalledWith("org_admin");
        });

        it("should query database for member record", async () => {
          await getUserOrgRole(testUserId, testOrgId);

          expect(mockDbSelect).toHaveBeenCalled();
        });
      });

      describe("Negative Cases", () => {
        it("should return null when no member record found", async () => {
          const mockSelectChain = {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([]),
          };
          mockDbSelect.mockReturnValue(mockSelectChain as unknown);

          const result = await getUserOrgRole(testUserId, testOrgId);

          expect(result).toBeNull();
        });
      });

      describe("Security Cases", () => {
        it("should only return role for specific user and org", async () => {
          await getUserOrgRole(testUserId, testOrgId);

          expect(mockDbSelect).toHaveBeenCalled();
        });
      });
    });

    describe("getUserAssignedProjects", () => {
      it("should return array of project IDs", async () => {
        const mockProjects = [
          { projectId: "proj-1" },
          { projectId: "proj-2" },
          { projectId: "proj-3" },
        ];
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue(mockProjects),
        } as unknown);

        const result = await getUserAssignedProjects(testUserId);

        expect(result).toEqual(["proj-1", "proj-2", "proj-3"]);
      });

      it("should return empty array when no projects assigned", async () => {
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue([]),
        } as unknown);

        const result = await getUserAssignedProjects(testUserId);

        expect(result).toEqual([]);
      });

      it("should handle large number of projects", async () => {
        const mockProjects = Array.from({ length: 100 }, (_, i) => ({
          projectId: `proj-${i}`,
        }));
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue(mockProjects),
        } as unknown);

        const result = await getUserAssignedProjects(testUserId);

        expect(result).toHaveLength(100);
      });
    });

    describe("buildPermissionContext", () => {
      it("should build complete context", async () => {
        // For PROJECT_EDITOR, it also queries assigned projects
        mockNormalizeRole.mockReturnValue(Role.PROJECT_EDITOR);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            // First call: getUserOrgRole
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([mockMemberRecord]),
            } as unknown;
          }
          // Second call: getUserAssignedProjects
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockResolvedValue([{ projectId: "proj-1" }]),
          } as unknown;
        });

        const result = await buildPermissionContext(
          testUserId,
          testOrgId,
          testProjectId
        );

        expect(result.userId).toBe(testUserId);
        expect(result.organizationId).toBe(testOrgId);
        expect(result.projectId).toBe(testProjectId);
        expect(result.role).toBeDefined();
      });

      it("should include assigned projects for editors", async () => {
        mockNormalizeRole.mockReturnValue(Role.PROJECT_EDITOR);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([{ role: "editor" }]),
            } as unknown;
          }
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockResolvedValue([{ projectId: "proj-1" }]),
          } as unknown;
        });

        const result = await buildPermissionContext(testUserId, testOrgId);

        expect(result.assignedProjectIds).toContain("proj-1");
      });

      it("should return empty assignedProjectIds for non-editors", async () => {
        mockNormalizeRole.mockReturnValue(Role.ORG_OWNER);
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([{ role: "org_owner" }]),
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await buildPermissionContext(testUserId, testOrgId);

        expect(result.assignedProjectIds).toEqual([]);
      });
    });
  });

  // ==========================================================================
  // ORGANIZATION-AWARE VARIABLE PERMISSIONS
  // ==========================================================================

  describe("Organization-Aware Variable Permissions", () => {
    const mockProject = [{ id: testProjectId, organizationId: testOrgId }];

    beforeEach(() => {
      // Setup project lookup
      mockDbSelect.mockImplementation(
        () =>
          ({
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue(mockProject),
          }) as unknown
      );
    });

    describe("resolveProjectPermissionContext", () => {
      it("should return null when project does not exist", async () => {
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]),
        } as unknown);

        const result = await resolveProjectPermissionContext(
          testUserId,
          "non-existent"
        );

        expect(result).toBeNull();
      });

      it("should return SUPER_ADMIN role for super admins", async () => {
        mockIsSuperAdmin.mockResolvedValue(true);
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([
            { id: testProjectId, organizationId: testOrgId },
          ]),
        } as unknown);

        const result = await resolveProjectPermissionContext(
          testUserId,
          testProjectId
        );

        expect(result).not.toBeNull();
        expect(result!.project.userRole).toBe(Role.SUPER_ADMIN);
        expect(result!.organizationId).toBe(testOrgId);
      });

      describe("with requireMembership", () => {
        const stubSelects = (membership: unknown[]) => {
          let callCount = 0;
          mockDbSelect.mockImplementation(() => {
            callCount++;
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue(
                callCount === 1 ? [{ id: testProjectId, organizationId: testOrgId }] : membership,
              ),
            } as unknown;
          });
        };

        it("returns null for a super admin who is not a member", async () => {
          mockIsSuperAdmin.mockResolvedValue(true);
          stubSelects([]);
          const result = await resolveProjectPermissionContext(testUserId, testProjectId, { requireMembership: true });
          expect(result).toBeNull();
        });

        it("resolves a member super admin from their membership, not super_admin", async () => {
          mockIsSuperAdmin.mockResolvedValue(true);
          mockNormalizeRole.mockReturnValue(Role.ORG_OWNER);
          stubSelects([{ role: "org_owner" }]);
          const result = await resolveProjectPermissionContext(testUserId, testProjectId, { requireMembership: true });
          expect(result!.project.userRole).toBe(Role.ORG_OWNER);
        });
      });

      it("should return ORG_OWNER role for org owners", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        mockNormalizeRole.mockReturnValue(Role.ORG_OWNER);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            // Project lookup
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([
                { id: testProjectId, organizationId: testOrgId },
              ]),
            } as unknown;
          }
          // Org membership lookup
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([{ role: "org_owner" }]),
          } as unknown;
        });

        const result = await resolveProjectPermissionContext(
          testUserId,
          testProjectId
        );

        expect(result).not.toBeNull();
        expect(result!.project.userRole).toBe(Role.ORG_OWNER);
      });

      it("should return null when user is not an org member", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([
                { id: testProjectId, organizationId: testOrgId },
              ]),
            } as unknown;
          }
          // No org membership
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([]),
          } as unknown;
        });

        const result = await resolveProjectPermissionContext(
          testUserId,
          testProjectId
        );

        expect(result).toBeNull();
      });

      it("returns null for a project-limited org member with no assignment to the project", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        // The real value: this spec mocks "./permissions" with its own Role enum, while the resolver uses the shared one.
        mockNormalizeRole.mockReturnValue("project_editor");
        const rows = [[{ id: testProjectId, organizationId: testOrgId }], [{ role: "project_editor" }], []];
        mockDbSelect.mockImplementation(() => ({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue(rows.shift() ?? []),
        }) as unknown);

        expect(await resolveProjectPermissionContext(testUserId, testProjectId)).toBeNull();
      });

      it("should resolve project-level role for regular org members", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        mockNormalizeRole.mockReturnValueOnce(Role.PROJECT_VIEWER); // Org role
        mockNormalizeRole.mockReturnValueOnce(Role.PROJECT_EDITOR); // Project role
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([
                { id: testProjectId, organizationId: testOrgId },
              ]),
            } as unknown;
          }
          if (callCount === 2) {
            // Org membership
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([{ role: "project_viewer" }]),
            } as unknown;
          }
          // Project membership
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([{ role: "project_editor" }]),
          } as unknown;
        });

        const result = await resolveProjectPermissionContext(
          testUserId,
          testProjectId
        );

        expect(result).not.toBeNull();
        expect(result!.project.userRole).toBe(Role.PROJECT_EDITOR);
      });

      it("should degrade to PROJECT_VIEWER when user has no project assignment", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        mockNormalizeRole.mockReturnValue(Role.PROJECT_VIEWER);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([
                { id: testProjectId, organizationId: testOrgId },
              ]),
            } as unknown;
          }
          if (callCount === 2) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([{ role: "project_viewer" }]),
            } as unknown;
          }
          // No project membership
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([]),
          } as unknown;
        });

        const result = await resolveProjectPermissionContext(
          testUserId,
          testProjectId
        );

        expect(result).not.toBeNull();
        expect(result!.project.userRole).toBe(Role.PROJECT_VIEWER);
      });
    });

    describe("checkPermissionWithContext", () => {
      it("should allow ORG_OWNER to create variables", () => {
        const ctx = {
          userId: testUserId,
          organizationId: testOrgId,
          orgPendingDeletion: false,
          project: { id: testProjectId, userRole: Role.ORG_OWNER },
        };

        const result = checkPermissionWithContext("variable", "create", ctx);

        expect(result).toBe(true);
      });

      it("should allow ORG_ADMIN to create variables", () => {
        const ctx = {
          userId: testUserId,
          organizationId: testOrgId,
          orgPendingDeletion: false,
          project: { id: testProjectId, userRole: Role.ORG_ADMIN },
        };

        const result = checkPermissionWithContext("variable", "create", ctx);

        expect(result).toBe(true);
      });

      it("should check permission based on role", () => {
        const ctx = {
          userId: testUserId,
          organizationId: testOrgId,
          orgPendingDeletion: false,
          project: { id: testProjectId, userRole: Role.PROJECT_VIEWER },
        };

        // hasPermission mock returns true by default
        const result = checkPermissionWithContext("variable", "view", ctx);

        expect(result).toBe(true);
      });
    });
  });

  // ==========================================================================
  // HELPER FUNCTION TESTS
  // ==========================================================================

  describe("Helper Functions", () => {
    describe("getProjectIdFromUrl", () => {
      it("should extract project ID from URL", () => {
        const req = {
          url: "http://localhost/api/projects/proj-123/tests",
        } as MockNextRequest;

        const result = getProjectIdFromUrl(req as unknown as NextRequest);

        expect(result).toBe("proj-123");
      });

      it("should return null when no project ID in URL", () => {
        const req = {
          url: "http://localhost/api/users",
        } as MockNextRequest;

        const result = getProjectIdFromUrl(req as unknown as NextRequest);

        expect(result).toBeNull();
      });

      it("should handle URL with project at end", () => {
        const req = {
          url: "http://localhost/api/projects/proj-456",
        } as MockNextRequest;

        const result = getProjectIdFromUrl(req as unknown as NextRequest);

        expect(result).toBe("proj-456");
      });

      it("should handle deeply nested URL", () => {
        const req = {
          url: "http://localhost/api/v1/org/123/projects/proj-789/tests/results",
        } as MockNextRequest;

        const result = getProjectIdFromUrl(req as unknown as NextRequest);

        expect(result).toBe("proj-789");
      });

      it("should return first project ID if multiple in URL", () => {
        const req = {
          url: "http://localhost/api/projects/proj-1/subprojects/proj-2",
        } as MockNextRequest;

        const result = getProjectIdFromUrl(req as unknown as NextRequest);

        // Returns first one after 'projects'
        expect(result).toBe("proj-1");
      });
    });
  });

  // ==========================================================================
  // SECURITY TESTS
  // ==========================================================================

  describe("Security", () => {
    describe("Project Isolation", () => {
      it("should return null for unassigned projects when user is not org member", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          if (callCount === 1) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([
                { id: "other-project", organizationId: "other-org" },
              ]),
            } as unknown;
          }
          // No org membership
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([]),
          } as unknown;
        });

        const result = await resolveProjectPermissionContext(
          testUserId,
          "other-project"
        );

        expect(result).toBeNull();
      });

      it("should return null when project does not exist", async () => {
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]),
        } as unknown);

        const result = await resolveProjectPermissionContext(
          testUserId,
          "non-existent"
        );

        expect(result).toBeNull();
      });
    });

    describe("Organization Scope", () => {
      it("should validate organization membership", async () => {
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]),
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await getUserOrgRole(testUserId, "other-org");

        expect(result).toBeNull();
      });
    });

    describe("Super Admin Validation", () => {
      it("should properly verify super admin status", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);

        const result = await requireSuperAdmin();

        expect(result.error).toBe("Super admin privileges required");
        expect(mockIsSuperAdmin).toHaveBeenCalledWith(testUserId);
      });

      it("should grant super admin immediate access", async () => {
        mockIsSuperAdmin.mockResolvedValue(true);

        const role = await getUserRole(testUserId, testOrgId);

        expect(role).toBe(Role.SUPER_ADMIN);
        // Should not check org role since super admin
      });
    });

    describe("Role Hierarchy", () => {
      it("should recognize ORG_OWNER as highest org role", () => {
        const ctx = {
          userId: testUserId,
          organizationId: testOrgId,
          orgPendingDeletion: false,
          project: { id: testProjectId, userRole: Role.ORG_OWNER },
        };

        const result = checkPermissionWithContext("variable", "delete", ctx);

        expect(result).toBe(true);
      });

      it("should recognize PROJECT_ADMIN can delete in projects", () => {
        const ctx = {
          userId: testUserId,
          organizationId: testOrgId,
          orgPendingDeletion: false,
          project: { id: testProjectId, userRole: Role.PROJECT_ADMIN },
        };

        const result = checkPermissionWithContext("variable", "delete", ctx);

        expect(result).toBe(true);
      });
    });
  });

  // ==========================================================================
  // EDGE CASES
  // ==========================================================================

  describe("Edge Cases", () => {
    describe("Missing Data", () => {
      it("should handle missing session user", async () => {
        mockAuthGetSession.mockResolvedValue({ user: null });

        await expect(requireAuth()).rejects.toThrow();
      });

      it("should handle empty organization ID", async () => {
        await getUserOrgRole(testUserId, "");

        // Should still make the query
        expect(mockDbSelect).toHaveBeenCalled();
      });

      it("should handle empty project ID", async () => {
        mockDbSelect.mockReturnValue({
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]),
        } as unknown);

        const result = await resolveProjectPermissionContext(testUserId, "");

        expect(result).toBeNull();
      });
    });

    describe("Special Characters", () => {
      it("should handle special characters in user ID", async () => {
        const specialUserId = "user-test-special";
        mockIsSuperAdmin.mockResolvedValue(false);

        const result = await getUserRole(specialUserId);

        expect(result).toBeDefined();
      });

      it("should handle UUID-style IDs", async () => {
        const uuidUserId = "550e8400-e29b-41d4-a716-446655440000";
        mockIsSuperAdmin.mockResolvedValue(false);

        const result = await getUserRole(uuidUserId);

        expect(result).toBeDefined();
      });
    });

    describe("Concurrent Access", () => {
      it("should handle concurrent role lookups", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);

        const promise1 = getUserRole(testUserId, testOrgId);
        const promise2 = getUserRole(testUserId, testOrgId);

        const [result1, result2] = await Promise.all([promise1, promise2]);

        expect(result1).toBeDefined();
        expect(result2).toBeDefined();
      });

      it("should handle concurrent permission context resolutions", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        mockNormalizeRole.mockReturnValue(Role.ORG_OWNER);
        let callCount = 0;
        mockDbSelect.mockImplementation(() => {
          callCount++;
          // Alternate between project lookup and org role
          if (callCount % 2 === 1) {
            return {
              from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              limit: jest.fn().mockResolvedValue([
                { id: testProjectId, organizationId: testOrgId },
              ]),
            } as unknown;
          }
          return {
            from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValue([{ role: "org_owner" }]),
          } as unknown;
        });

        const promises = Array.from({ length: 5 }, () =>
          resolveProjectPermissionContext(testUserId, testProjectId)
        );

        const results = await Promise.all(promises);

        expect(results.every((r) => r !== null)).toBe(true);
      });
    });

    describe("Error Recovery", () => {
      it("should throw on database error in permission context resolution", async () => {
        mockDbSelect.mockImplementation(() => {
          throw new Error("Database unavailable");
        });

        await expect(
          resolveProjectPermissionContext(testUserId, testProjectId)
        ).rejects.toThrow("Database unavailable");
      });
    });
  });

  // ==========================================================================
  // CROSS-ORG ACCESS DENIAL TESTS (IDOR Prevention)
  // ==========================================================================

  describe("hasPermissionForUser with a missing organization", () => {
    it.each([null, undefined, ""])("denies resource checks whose organizationId is %p", async (organizationId) => {
      mockIsSuperAdmin.mockResolvedValue(false);
      const result = await hasPermissionForUser(testUserId, "monitor", "view", {
        organizationId: organizationId as unknown as string,
        projectId: testProjectId,
      });
      expect(result).toBe(false);
      expect(mockDbSelect).not.toHaveBeenCalled();
    });
  });

  describe("forbiddenOrNotFound", () => {
    const membership = (rows: unknown[]) =>
      mockDbSelect.mockReturnValue({
        from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue(rows),
      } as unknown);

    it("answers 404, like a missing id, when the caller has no standing in the organization", async () => {
      mockIsSuperAdmin.mockResolvedValue(false);
      membership([]);
      const res = await forbiddenOrNotFound(testUserId, "other-org", "forbidden", "missing");
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "missing" });
    });

    it("answers 404 for a resource with no organization", async () => {
      mockIsSuperAdmin.mockResolvedValue(false);
      expect((await forbiddenOrNotFound(testUserId, null, "forbidden", "missing")).status).toBe(404);
    });

    it("answers 403 to a member of the organization", async () => {
      mockIsSuperAdmin.mockResolvedValue(false);
      mockNormalizeRole.mockReturnValue(Role.PROJECT_VIEWER);
      membership([{ role: "project_viewer" }]);
      const res = await forbiddenOrNotFound(testUserId, testOrgId, "forbidden", "missing");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    });

    it("tells a member of an organization pending deletion why the write was refused", async () => {
      const { isOrgPendingDeletion } = jest.requireMock("@/lib/deletion/org-state");
      isOrgPendingDeletion.mockResolvedValueOnce(true);
      mockIsSuperAdmin.mockResolvedValue(false);
      mockNormalizeRole.mockReturnValue(Role.ORG_OWNER);
      membership([{ role: "org_owner" }]);
      const res = await forbiddenOrNotFound(testUserId, testOrgId, "forbidden", "missing");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ code: "ORG_PENDING_DELETION" });
    });

    it("never reveals the pending state to someone with no standing in the organization", async () => {
      const { isOrgPendingDeletion } = jest.requireMock("@/lib/deletion/org-state");
      isOrgPendingDeletion.mockResolvedValue(true);
      mockIsSuperAdmin.mockResolvedValue(false);
      membership([]);
      const res = await forbiddenOrNotFound(testUserId, "other-org", "forbidden", "missing");
      isOrgPendingDeletion.mockResolvedValue(false);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "missing" });
    });

    it("answers 403 to a super admin", async () => {
      mockIsSuperAdmin.mockResolvedValue(true);
      expect((await forbiddenOrNotFound(testUserId, testOrgId, "forbidden", "missing")).status).toBe(403);
    });
  });

  describe("Cross-Organization Access Denial", () => {
    const userOrgId = "org-user-belongs-to";
    const otherOrgId = "org-user-does-not-belong-to";

    describe("hasPermission with organizationId context", () => {
      it("should deny access when user is not a member of the organization", async () => {
        // User is authenticated but NOT a member of otherOrgId
        mockIsSuperAdmin.mockResolvedValue(false);
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]), // No membership record
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("test", "view", {
          organizationId: otherOrgId,
        });

        expect(result).toBe(false);
      });

      it("should allow access when user IS a member of the organization", async () => {
        // User is authenticated AND a member of userOrgId
        mockIsSuperAdmin.mockResolvedValue(false);
        mockNormalizeRole.mockReturnValue(Role.ORG_ADMIN);
        // Mock needs to handle both getUserOrgRole (uses .limit()) and getUserAssignedProjects (no .limit())
        // getUserOrgRole: select().from().where().limit() - limit() returns promise
        // getUserAssignedProjects: select().from().where() - where() returns promise (array)
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([{ role: "org_admin" }]),
            // Also support being awaited directly for getUserAssignedProjects
            then: (resolve: (value: unknown[]) => void) => resolve([]),
          }),
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("test", "view", {
          organizationId: userOrgId,
        });

        expect(result).toBe(true);
      });

      it("should allow super admin to access any organization", async () => {
        // Super admin can access any org
        mockIsSuperAdmin.mockResolvedValue(true);
        // Mock for getUserAssignedProjects
        const mockWhereResult = Object.assign([], {
          limit: jest.fn().mockResolvedValue([]),
          map: jest.fn().mockReturnValue([]),
        });
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue(mockWhereResult),
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("test", "view", {
          organizationId: otherOrgId,
        });

        expect(result).toBe(true);
      });

      it("should allow access when no organizationId is provided", async () => {
        // No org context means no org-level check needed
        mockIsSuperAdmin.mockResolvedValue(false);
        mockNormalizeRole.mockReturnValue(Role.PROJECT_VIEWER);
        // Mock for getUserAssignedProjects
        const mockWhereResult = Object.assign([], {
          limit: jest.fn().mockResolvedValue([]),
          map: jest.fn().mockReturnValue([]),
        });
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue(mockWhereResult),
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("test", "view", {});

        expect(result).toBe(true);
      });

      it("should deny unauthenticated users", async () => {
        mockAuthGetSession.mockResolvedValue(null);

        const result = await hasPermission("test", "view", {
          organizationId: userOrgId,
        });

        expect(result).toBe(false);
      });
    });

    describe("Cross-tenant IDOR attack scenarios", () => {
      it("should prevent authenticated user from viewing another org's tests", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]), // Not a member
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("test", "view", {
          organizationId: otherOrgId,
        });

        expect(result).toBe(false);
      });

      it("should prevent authenticated user from viewing another org's jobs", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]), // Not a member
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("job", "view", {
          organizationId: otherOrgId,
        });

        expect(result).toBe(false);
      });

      it("should prevent authenticated user from viewing another org's projects", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]), // Not a member
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("project", "view", {
          organizationId: otherOrgId,
        });

        expect(result).toBe(false);
      });

      it("should prevent authenticated user from viewing another org's members", async () => {
        mockIsSuperAdmin.mockResolvedValue(false);
        const mockSelectChain = {
          from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue([]), // Not a member
        };
        mockDbSelect.mockReturnValue(mockSelectChain as unknown);

        const result = await hasPermission("organization", "view", {
          organizationId: otherOrgId,
        });

        expect(result).toBe(false);
      });
    });
  });
});


describe("global run cancellation", () => {
  beforeEach(() => jest.clearAllMocks());
  it("allows database-backed super admins without tenant membership", async () => {
    mockIsSuperAdmin.mockResolvedValue(true);
    await expect(canCancelRunInProject("admin", "project", "other-org")).resolves.toBe(true);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });
  it("keeps ordinary nonmembers denied", async () => {
    mockIsSuperAdmin.mockResolvedValue(false);
    mockDbSelect.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
    await expect(canCancelRunInProject("user", "project", "other-org")).resolves.toBe(false);
  });
});


describe("rate limit boundary", () => {
  it("shares a limit across forwarded suffixes and never replays a failed handler", async () => {
    const limiter = withRateLimit(1, 60_000);
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const handler = jest.fn().mockRejectedValue(new Error("handler failed"));
    const request = (suffix: string) => ({ headers: new Headers({ "x-forwarded-for": `192.0.2.1, ${suffix}` }), url: "http://localhost", method: "POST" } as NextRequest);
    await expect(limiter(request("proxy-a"), handler)).rejects.toThrow("handler failed");
    expect(handler).toHaveBeenCalledTimes(1);
    // The audit log takes five seconds, which the caller has then waited already.
    jest.mocked(logAuditEvent).mockImplementationOnce(async () => void clock.mockReturnValue(1_005_000));
    const blocked = await limiter(request("proxy-b"), handler);
    clock.mockRestore();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("55");
    // The audit log's user column takes only a real user.
    expect(jest.mocked(logAuditEvent).mock.lastCall![0]).not.toHaveProperty("userId");
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
