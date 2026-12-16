/** @jest-environment node */
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const wheres: SQL[] = [];
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(async () => ({ userId: "u1", isCliAuth: false })), isAuthError: () => false, authErrorStatus: () => 401 }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(), isImpersonatedSession: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: jest.fn() }));
jest.mock("@/lib/deletion/organization", () => ({ OrganizationMembershipChangedError: class extends Error {}, requestOrganizationDeletion: jest.fn() }));
jest.mock("@/lib/deletion/reauth", () => ({ isFreshSession: jest.fn(), reauthRequiredResponse: jest.fn() }));
jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "o", name: "Acme", userRole: "org_owner" }] }) }),
        where: async (w: SQL) => { wheres.push(w); return [{ count: 2 }]; },
      }),
    }),
  },
}));
import { GET } from "./route";

const ORG_ID = "267cc333-3242-5fc2-821c-51a1a17b9580";

it("does not count soft-deleted projects in projectCount", async () => {
  const res = await GET(new NextRequest(`https://app.supercheck.io/api/organizations/${ORG_ID}`), { params: Promise.resolve({ id: ORG_ID }) });
  expect(res.status).toBe(200);
  const queries = wheres.map((w) => new PgDialect().sqlToQuery(w));
  expect(queries.some((q) => q.params.includes("deleted") && q.sql.includes('"status"') && q.sql.includes("<>"))).toBe(true);
});
