/** @jest-environment node */

const mockSelect = jest.fn();

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "Project changed",
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1", userRole: "org_owner" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/utils/db", () => ({ db: { select: (...a: unknown[]) => mockSelect(...a) } }));

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { getSreServices } from "./sre-services";

const serviceRow = (id: string) => ({
  id,
  name: id,
  description: null,
  tier: "2",
  environment: null,
  ownerTeam: null,
  ownerUserId: null,
  repoUrl: null,
  otelServiceName: null,
  slackChannel: null,
  status: "active",
  tags: [],
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
});

function mockQueries(counts: unknown[]) {
  const countWhere = jest.fn(() => ({ groupBy: async () => counts }));
  mockSelect
    .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [serviceRow("s1"), serviceRow("s2")] }) }) })
    .mockReturnValueOnce({ from: () => ({ where: countWhere }) });
  return countWhere;
}

describe("getSreServices incidents in the last 30 days", () => {
  beforeEach(() => jest.clearAllMocks());

  it("attaches each service's count from one grouped query, 0 when it has none", async () => {
    mockQueries([{ serviceId: "s1", total: 3 }]);
    const result = await getSreServices("p1");
    expect(result.success && result.services.map((s) => [s.id, s.incidents30d])).toEqual([["s1", 3], ["s2", 0]]);
    expect(mockSelect).toHaveBeenCalledTimes(2); // services + counts, not one count per service
  });

  it("scopes the count by organization and project, only incidents with a primary service, from 30 days ago", async () => {
    const countWhere = mockQueries([]);
    const now = Date.now();
    await getSreServices("p1");
    const query = new PgDialect().sqlToQuery((countWhere.mock.calls as unknown as [SQL][])[0][0]);
    expect(query.sql).toContain('"sre_incidents"."organization_id" = $1');
    expect(query.sql).toContain('"sre_incidents"."project_id" = $2');
    expect(query.sql).toContain('"sre_incidents"."primary_service_id" is not null');
    expect(query.sql).toContain('"sre_incidents"."created_at" >= $3');
    expect(query.params.slice(0, 2)).toEqual(["o1", "p1"]);
    const since = new Date(query.params[2] as string).getTime();
    expect(now - since).toBeGreaterThanOrEqual(30 * 24 * 60 * 60 * 1000 - 1000);
    expect(now - since).toBeLessThan(30 * 24 * 60 * 60 * 1000 + 5000);
  });

  it("adds the name of the person who owns a service", async () => {
    mockSelect
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [{ ...serviceRow("s1"), ownerUserId: "u7" }, serviceRow("s2")] }) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => ({ groupBy: async () => [] }) }) })
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ id: "u7", name: "Pat Lab" }] }) });
    const result = await getSreServices("p1");
    expect(result.success && result.services.map((s) => s.ownerName)).toEqual(["Pat Lab", null]);
  });

  it("still returns the services when the owner lookup fails", async () => {
    mockSelect
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [{ ...serviceRow("s1"), ownerUserId: "u7" }] }) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => ({ groupBy: async () => [] }) }) })
      .mockReturnValueOnce({ from: () => ({ where: async () => { throw new Error("connection lost"); } }) });
    const result = await getSreServices("p1");
    expect(result.success && result.services.map((s) => s.id)).toEqual(["s1"]);
  });
});
