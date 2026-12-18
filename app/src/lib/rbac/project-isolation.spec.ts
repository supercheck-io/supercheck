/** @jest-environment node */
// A project-limited org member (project_editor / project_admin) has no access to a project they are not assigned to.
import { member, projectMembers } from "@/db/schema";

let mockRows: (table: unknown) => unknown[] = () => [];
jest.mock("@/utils/db", () => {
  const chain = (rows: () => unknown[]) => {
    const node: Record<string, unknown> = {};
    for (const name of ["innerJoin", "leftJoin", "where", "orderBy", "groupBy"]) node[name] = () => node;
    node.limit = async () => rows();
    node.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve);
    return node;
  };
  return { db: { select: () => ({ from: (table: unknown) => chain(() => mockRows(table)) }) } };
});
jest.mock("./super-admin", () => ({ isSuperAdmin: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/deletion/org-state", () => ({
  isOrgPendingDeletion: jest.fn().mockResolvedValue(false),
  isProjectDeleted: jest.fn().mockResolvedValue(false),
  OrgPendingDeletionError: class extends Error {},
  pendingDeletionResponse: jest.fn(),
}));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ getClientIP: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import { hasPermissionForUser } from "./middleware";

const rowsFor = (orgRole: string, assigned: unknown[]) => {
  mockRows = (table) =>
    table === member ? [{ role: orgRole }] : table === projectMembers ? assigned : [];
};
const ctx = { organizationId: "org-1", projectId: "project-1" };

describe.each(["project_editor", "project_admin"])("%s", (orgRole) => {
  it("is denied on a project it is not assigned to, even to view", async () => {
    rowsFor(orgRole, []);
    expect(await hasPermissionForUser("user-1", "test", "view", ctx)).toBe(false);
  });

  it("can view the project it is assigned to", async () => {
    rowsFor(orgRole, [{ role: orgRole, projectId: "project-1" }]);
    expect(await hasPermissionForUser("user-1", "test", "view", ctx)).toBe(true);
  });
});

it("keeps the org-wide read-only viewer able to view any project", async () => {
  rowsFor("project_viewer", []);
  expect(await hasPermissionForUser("user-1", "test", "view", ctx)).toBe(true);
});
