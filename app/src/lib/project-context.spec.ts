jest.mock("@/lib/deletion/org-state", () => ({ isOrgPendingDeletion: jest.fn().mockResolvedValue(false) }));
jest.mock("next/headers", () => ({
  headers: jest.fn(),
}));

jest.mock("@/lib/session-cache", () => ({
  getCachedAuthSession: jest.fn(),
}));

jest.mock("./rbac/unified-auth", () => ({
  getUnifiedAuthContext: jest.fn(),
}));

jest.mock("@/utils/auth", () => ({
  auth: {},
}));

jest.mock("@/utils/db", () => ({
  db: { select: jest.fn(), update: jest.fn() },
}));

jest.mock("./session", () => ({
  getActiveOrganization: jest.fn(),
  getUserProjects: jest.fn(),
  getSelectableProjects: jest.fn(),
  getCurrentUser: jest.fn(),
}));

jest.mock("./rbac/middleware", () => ({
  getUserOrgRole: jest.fn(),
}));

jest.mock("./rbac/permissions", () => ({
  Role: {
    SUPER_ADMIN: "super_admin",
    ORG_OWNER: "org_owner",
    ORG_ADMIN: "org_admin",
    PROJECT_ADMIN: "project_admin",
    PROJECT_EDITOR: "project_editor",
    PROJECT_VIEWER: "project_viewer",
  },
}));

jest.mock("./rbac/role-normalizer", () => ({
  ...jest.requireActual("./rbac/role-normalizer"),
  roleToString: jest.fn((role: string) => role),
}));

import { headers } from "next/headers";
import { getCachedAuthSession } from "@/lib/session-cache";
import { getUnifiedAuthContext } from "./rbac/unified-auth";
import { db } from "@/utils/db";
import { getActiveOrganization, getCurrentUser, getUserProjects, getSelectableProjects } from "./session";
import { getCurrentProjectContext, requireProjectContext, switchProject } from "./project-context";
import { PgDialect } from "drizzle-orm/pg-core";

const mockHeaders = headers as jest.Mock;
const mockGetCachedAuthSession = getCachedAuthSession as jest.Mock;
const mockGetUnifiedAuthContext = getUnifiedAuthContext as jest.Mock;

describe("requireProjectContext", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue({ get: jest.fn().mockReturnValue(null) });
    mockGetCachedAuthSession.mockResolvedValue({
      session: { token: "session-token" },
      user: { id: "user-1" },
    });
  });

  it("preserves super admin project context without organization membership", async () => {
    mockGetUnifiedAuthContext.mockResolvedValue({
      isValid: true,
      userId: "user-1",
      userEmail: "admin@example.com",
      impersonatedBy: null,
      projectId: "project-1",
      projectName: "Production",
      projectRole: "super_admin",
      isDefaultProject: true,
      organizationId: "org-1",
      organizationSlug: "acme",
      organizationRole: "super_admin",
      subscriptionStatus: null,
      polarCustomerId: null,
    });

    const context = await requireProjectContext();

    expect(context).toEqual({
      userId: "user-1",
      organizationId: "org-1",
      orgPendingDeletion: false,
      project: {
        id: "project-1",
        name: "Production",
        slug: undefined,
        organizationId: "org-1",
        isDefault: true,
        userRole: "super_admin",
      },
    });
  });

  it.each(["project_admin", "project_editor"])(
    "denies unassigned project-limited organization role %s",
    async (organizationRole) => {
      mockGetUnifiedAuthContext.mockResolvedValue({
        isValid: true,
        userId: "user-1",
        projectId: "project-a",
        projectName: "Project A",
        organizationId: "org-1",
        organizationRole,
        projectRole: null,
      });

      await expect(requireProjectContext()).rejects.toThrow("Access denied");
    },
  );

  it.each(["project_viewer"])(
    "keeps org-wide read-only organization role %s as project viewer on any project",
    async (organizationRole) => {
      mockGetUnifiedAuthContext.mockResolvedValue({
        isValid: true,
        userId: "user-1",
        projectId: "project-a",
        projectName: "Project A",
        organizationId: "org-1",
        organizationRole,
        projectRole: null,
      });

      const context = await requireProjectContext();

      expect(context.project.userRole).toBe("project_viewer");
      expect(context.organizationId).toBe("org-1");
    },
  );
});

describe("requireProjectContext expected-project header", () => {
  const unified = { isValid: true, userId: "user-1", projectId: "project-a", projectName: "A", organizationId: "org-1", organizationRole: "org_owner", projectRole: null };
  const withHeaders = (values: Record<string, string>) =>
    mockHeaders.mockResolvedValue({ get: jest.fn((name: string) => values[name] ?? null) });
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCachedAuthSession.mockResolvedValue({ session: { token: "session-token" }, user: { id: "user-1" } });
    mockGetUnifiedAuthContext.mockResolvedValue(unified);
  });

  it("accepts the request when the expected project is the active one", async () => {
    withHeaders({ "x-supercheck-project-id": "project-a" });
    await expect(requireProjectContext()).resolves.toMatchObject({ project: { id: "project-a" } });
  });

  it("accepts the request when no expected project is sent", async () => {
    withHeaders({});
    await expect(requireProjectContext()).resolves.toMatchObject({ project: { id: "project-a" } });
  });

  it("refuses the request with PROJECT_MISMATCH when the active project is another one", async () => {
    withHeaders({ "x-supercheck-project-id": "project-b" });
    await expect(requireProjectContext()).rejects.toMatchObject({ message: "Project changed in another tab", code: "PROJECT_MISMATCH" });
  });

  it("refuses a session without a role in the project with PROJECT_ACCESS_DENIED", async () => {
    withHeaders({});
    mockGetUnifiedAuthContext.mockResolvedValue({ ...unified, organizationRole: null, projectRole: null });
    await expect(requireProjectContext()).rejects.toMatchObject({ code: "PROJECT_ACCESS_DENIED" });
  });

  it("refuses an explicitly requested project the session cannot use with PROJECT_ACCESS_DENIED", async () => {
    withHeaders({ "x-project-id": "project-x" });
    mockGetUnifiedAuthContext.mockResolvedValue({ ...unified, projectId: null });
    await expect(requireProjectContext()).rejects.toMatchObject({ code: "PROJECT_ACCESS_DENIED" });
  });

  it("answers another organization's real project exactly like a missing one, so ids cannot be probed", async () => {
    withHeaders({ "x-project-id": "foreign-project" });
    mockGetUnifiedAuthContext.mockResolvedValue({ isValid: false, error: "Not a member of this project's organization" });
    const foreign = await requireProjectContext().catch((error: Error & { code?: string }) => ({ message: error.message, code: error.code }));
    mockGetUnifiedAuthContext.mockResolvedValue({ ...unified, projectId: null });
    const missing = await requireProjectContext().catch((error: Error & { code?: string }) => ({ message: error.message, code: error.code }));
    expect(foreign).toEqual(missing);
    expect(foreign).toMatchObject({ code: "PROJECT_ACCESS_DENIED" });
  });

  it("refuses a member removed from the active project's organization with PROJECT_ACCESS_DENIED, without the header too", async () => {
    withHeaders({});
    mockGetUnifiedAuthContext.mockResolvedValue({ isValid: false, error: "Not a member of this project's organization" });
    const error = await requireProjectContext().catch((caught) => caught);
    expect(error).toMatchObject({ code: "PROJECT_ACCESS_DENIED" });
    const { isAuthError, authErrorStatus } = jest.requireActual("./auth-context");
    expect([isAuthError(error), authErrorStatus(error)]).toEqual([true, 403]);
  });

  it.each(["Internal auth error", "Invalid session", "User is banned"])("keeps %s its own failure, not an access denial", async (reason) => {
    withHeaders({ "x-project-id": "project-x" });
    mockGetUnifiedAuthContext.mockResolvedValue({ isValid: false, error: reason });
    const error = await requireProjectContext().catch((caught: Error & { code?: string }) => caught);
    expect(error).toMatchObject({ message: reason });
    expect((error as { code?: string }).code).toBeUndefined();
  });
});

describe("default project recovery", () => {
  const set = jest.fn();
  const returning = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCachedAuthSession.mockResolvedValue({ session: { token: "session-token" }, user: { id: "user-1" } });
    (getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
    (getActiveOrganization as jest.Mock).mockResolvedValue({ id: "org-b" });
    (getUserProjects as jest.Mock).mockResolvedValue([{ id: "project-b", name: "Project B", organizationId: "org-b", isDefault: true, role: "org_owner" }]);
    const rows = (values: unknown[]) => ({ from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue(values) });
    (db.select as jest.Mock).mockReset().mockReturnValueOnce(rows([{ activeOrganizationId: "org-b", activeProjectId: "project-a", userId: "user-1" }]))
      .mockReturnValueOnce(rows([{ id: "project-a", organizationId: "org-a" }]));
    returning.mockResolvedValue([{ id: "session-id" }]);
    set.mockReturnValue({ where: jest.fn().mockReturnValue({ returning }) });
    (db.update as jest.Mock).mockReturnValue({ set });
  });

  it("recovers a stale project using the selected organization's default", async () => {
    expect(await getCurrentProjectContext()).toMatchObject({ id: "project-b", organizationId: "org-b" });
    expect(set).toHaveBeenCalledWith({ activeOrganizationId: "org-b", activeProjectId: "project-b" });
  });

  it("grants nothing to a member with no usable project: no assignment is created", async () => {
    (getUserProjects as jest.Mock).mockResolvedValue([]);
    const insert = jest.fn();
    (db as unknown as { insert: jest.Mock }).insert = insert;
    expect(await getCurrentProjectContext()).toBeNull();
    expect(insert).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("returns no stale project when a newer selection wins the conditional update", async () => {
    returning.mockResolvedValue([]);
    expect(await getCurrentProjectContext()).toBeNull();
  });
});


describe("project switching across account and invited projects", () => {
  const set = jest.fn();
  const returning = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCachedAuthSession.mockResolvedValue({ session: { token: "session-token" }, user: { id: "user-1" } });
    (getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
    (getActiveOrganization as jest.Mock).mockResolvedValue({ id: "oldest-org" });
    (getSelectableProjects as jest.Mock).mockResolvedValue([
      { id: "project-2", name: "Project Two", organizationId: "oldest-org", isDefault: false, role: "org_owner" },
    ]);
    returning.mockResolvedValue([{ activeProjectId: "project-2" }]);
    set.mockReturnValue({ where: jest.fn().mockReturnValue({ returning }) });
    (db.update as jest.Mock).mockReturnValue({ set });
    (db.select as jest.Mock).mockReset().mockReturnValue({ from: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue([{ activeProjectId: "previous-project", activeOrganizationId: "oldest-org" }]) });
  });
  it("selects another project and repairs a legacy organization's session scope", async () => {
    expect(await switchProject("project-2")).toMatchObject({ success: true, project: { id: "project-2", organizationId: "oldest-org" } });
    expect(getSelectableProjects).toHaveBeenCalledWith("user-1");
    expect(set).toHaveBeenCalledWith({ activeOrganizationId: "oldest-org", activeProjectId: "project-2" });
  });
  it("rejects a project without membership", async () => {
    expect(await switchProject("foreign-project")).toMatchObject({ success: false });
    expect(db.update).not.toHaveBeenCalled();
  });
  it("selects an invited project and uses its host organization for authorization and billing", async () => {
    (getSelectableProjects as jest.Mock).mockResolvedValue([{ id: "project-2", name: "Invited Project", organizationId: "host-org", isDefault: false, role: "project_editor" }]);
    expect(await switchProject("project-2")).toMatchObject({ success: true, project: { organizationId: "host-org", userRole: "project_editor" } });
    expect(set).toHaveBeenCalledWith({ activeOrganizationId: "host-org", activeProjectId: "project-2" });
  });
  it("fails closed when the session update no longer matches", async () => {
    returning.mockResolvedValue([]);
    expect(await switchProject("project-2")).toMatchObject({ success: false });
    const where = set.mock.results[0].value.where.mock.calls[0][0];
    const query = new PgDialect().sqlToQuery(where);
    expect(query.params).toContain("previous-project");
    expect(query.params).toContain("oldest-org");
  });
  it("requires an authenticated session", async () => {
    mockGetCachedAuthSession.mockResolvedValue(null);
    expect(await switchProject("project-2")).toMatchObject({ success: false, message: "Not authenticated" });
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe("requireProjectContext for a member with no projects", () => {
  it("is a 403, because the session is valid and signing in again would not help", async () => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue({ get: jest.fn().mockReturnValue(null) });
    mockGetCachedAuthSession.mockResolvedValue({ session: { token: "session-token" }, user: { id: "user-1" } });
    mockGetUnifiedAuthContext.mockResolvedValue({ isValid: true, userId: "user-1", projectId: null, organizationId: null });
    const limit = jest.fn().mockResolvedValue([{ activeProjectId: null, activeOrganizationId: "org-1", userId: "user-1", impersonatedBy: null }]);
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: () => ({ limit }) }) });
    (getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
    (getActiveOrganization as jest.Mock).mockResolvedValue({ id: "org-1" });
    (getUserProjects as jest.Mock).mockResolvedValue([]);
    await expect(requireProjectContext()).rejects.toMatchObject({
      code: "PROJECT_ACCESS_DENIED",
      message: expect.stringContaining("No active project found"),
    });
  });
});
