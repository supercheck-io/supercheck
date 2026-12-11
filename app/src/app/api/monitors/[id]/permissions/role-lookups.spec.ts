/** @jest-environment node */
/**
 * SC-96: GET /api/monitors/[id]/permissions must read the caller's global role (user.role) at most
 * twice per request: once when the session is loaded (joined to the user row) and once when
 * permission resolution checks super admin. Route handlers get no React render scope, so `cache()`d
 * helpers such as isSuperAdmin/getUserRole still execute on every call; passing the already-resolved
 * standing down is what keeps the permission-side read at one.
 *
 * Real middleware, real route, fake `db`: every select is answered per source table and every
 * selection that reads the `user` table's `role` column is counted, standalone or joined.
 */

type Row = Record<string, unknown>;
type Selection = Record<string, { table?: unknown }>;

const findFirst = jest.fn();
const userRoleReads: string[] = [];

/** Fixture toggles; set per test before calling the route. */
const fixture = {
  memberRole: "project_editor" as string | null,
  userRole: "project_editor",
};

jest.mock("@/utils/db", () => {
  const schema = jest.requireActual("@/db/schema") as Record<string, unknown>;

  function rowsFor(selection: Selection): Row[] {
    const table = (Object.values(selection)[0] as { table?: unknown } | undefined)?.table;
    if (table === schema.user) {
      userRoleReads.push("user.role (standalone)");
      return [{ role: fixture.userRole, twoFactorEnabled: true }];
    }
    if (table === schema.session) {
      // Unified auth selects the user row alongside the session.
      if ("email" in selection) {
        userRoleReads.push("user.role (session join)");
        return [{
          userId: "u1",
          activeProjectId: "p1",
          activeOrgId: "o1",
          impersonatedBy: null,
          email: "member@example.com",
          role: fixture.userRole,
          twoFactorEnabled: true,
          banned: null,
          banExpires: null,
        }];
      }
      return [{ userId: "u1", impersonatedBy: null }];
    }
    if (table === schema.projects) {
      if ("pending" in selection) return [{ id: "p1", organizationId: "o1", pending: null }];
      return [{
        projectId: "p1",
        projectName: "Project",
        projectIsDefault: true,
        projectOrgId: "o1",
        projectRole: fixture.memberRole,
        orgRole: fixture.memberRole,
        orgSlug: "project",
        subStatus: null,
        polarId: null,
        orgPendingAt: null,
      }];
    }
    if (table === schema.member) return fixture.memberRole ? [{ role: fixture.memberRole }] : [];
    if (table === schema.projectMembers) return [{ role: "project_editor" }];
    if (table === schema.organization) return [{ deletionRequestedAt: null }];
    return [];
  }

  const select = jest.fn((selection: Selection) => {
    const query: Record<string, unknown> = {};
    const chain = () => query;
    query.from = chain;
    query.innerJoin = chain;
    query.leftJoin = chain;
    query.where = chain;
    query.orderBy = chain;
    query.limit = chain;
    query.for = chain;
    // Awaiting the builder resolves the fixture rows for the table it selects from.
    query.then = (resolve: (rows: Row[]) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(rowsFor(selection)).then(resolve, reject);
    return query;
  });
  return { db: { select, query: { monitors: { findFirst: (...args: unknown[]) => findFirst(...args) } } } };
});

jest.mock("@/utils/auth", () => ({
  auth: {
    api: {
      getSession: jest.fn(async () => ({
        user: { id: "u1", email: "member@example.com", name: "Member" },
        session: { token: "session-token" },
      })),
    },
  },
}));

jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import { NextRequest } from "next/server";
import { GET } from "./route";

const call = () =>
  GET(new NextRequest("http://localhost/api/monitors/x/permissions"), {
    params: Promise.resolve({ id: "018f0000-0000-7000-8000-000000000001" }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  userRoleReads.length = 0;
  fixture.memberRole = "project_editor";
  fixture.userRole = "project_editor";
  findFirst.mockResolvedValue({ organizationId: "o1", projectId: "p1" });
});

describe("GET /api/monitors/[id]/permissions global role reads", () => {
  it("reads user.role twice for an allowed request", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { userRole: "project_editor" } });
    expect(userRoleReads).toEqual(["user.role (session join)", "user.role (standalone)"]);
  });

  it("reads user.role twice for a super admin, for every flag it reports", async () => {
    fixture.userRole = "super_admin";
    fixture.memberRole = null;
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { userRole: "super_admin", canEdit: true, canDelete: true, canToggle: true },
    });
    expect(userRoleReads).toEqual(["user.role (session join)", "user.role (standalone)"]);
  });
});
