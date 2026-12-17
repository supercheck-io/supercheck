jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: jest.fn() }, sreIncidents: { findFirst: jest.fn() } }, transaction: jest.fn() } }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({ userId: "u", organizationId: "o", project: { id: "p", name: "P" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn(), checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
import { db } from "@/utils/db";
import { createIncident } from "./create-incident";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

it("rejects an unbounded affectedComponentIds list before touching the database", async () => {
  const result = await createIncident({
    statusPageId: uuid(1),
    name: "Outage",
    status: "investigating",
    impact: "minor",
    affectedComponentIds: Array.from({ length: 101 }, (_, i) => uuid(i + 10)),
  } as never);
  expect(result.success).toBe(false);
  expect(db.query.statusPages.findFirst).not.toHaveBeenCalled();
});

it("scopes the for-update locks on the status page and SRE incident to the org and project", async () => {
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: uuid(1), language: "en" });
  (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: uuid(2) });
  (db as unknown as { select: jest.Mock }).select = jest.fn(() => ({ from: () => ({ where: async () => [{ id: uuid(3) }] }) }));
  const wheres: unknown[] = [];
  const tx = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          wheres.push(condition);
          const lock = async () => [{ statusPageIncidentId: null }];
          return { for: lock, orderBy: () => ({ for: lock }) };
        },
      }),
    }),
    query: { incidents: { findFirst: jest.fn().mockResolvedValue(undefined) } },
    // Only the two locks are under test: stop at the first write.
    insert: () => {
      throw new Error("stop after the locks");
    },
  };
  (db.transaction as jest.Mock).mockImplementation((callback: (t: typeof tx) => unknown) => callback(tx));
  const result = await createIncident({
    statusPageId: uuid(1),
    sreIncidentId: uuid(2),
    name: "Outage",
    status: "investigating",
    impact: "minor",
    affectedComponentIds: [uuid(3)],
  } as never);
  expect(result.success).toBe(false);
  const { PgDialect } = jest.requireActual("drizzle-orm/pg-core") as typeof import("drizzle-orm/pg-core");
  // Status page, affected components (not org-scoped: ids and page), then SRE incident.
  expect(wheres).toHaveLength(3);
  for (const where of [wheres[0], wheres[2]]) {
    expect(new PgDialect().sqlToQuery(where as never).params).toEqual(expect.arrayContaining(["o", "p"]));
  }
});

it("tells the user when the SRE incident already has a public incident on the page", async () => {
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: uuid(1), language: "en" });
  (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: uuid(2) });
  (db as unknown as { select: jest.Mock }).select = jest.fn(() => ({ from: () => ({ where: async () => [{ id: uuid(3) }] }) }));
  (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
    select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) }),
    query: { incidents: { findFirst: async () => ({ id: uuid(9) }) } },
  }));
  const result = await createIncident({
    statusPageId: uuid(1), sreIncidentId: uuid(2), name: "Outage", status: "investigating", impact: "minor",
    affectedComponentIds: [uuid(3)], componentStatus: "partial_outage", deliverNotifications: false,
  } as never);
  expect(result).toEqual({ success: false, message: "This incident already has a public incident on this status page." });
});

it("checks a status page and its components belong to the project before a declare writes anything", async () => {
  const { findStatusPageTargetError } = await import("@/lib/status-page-incident-core");
  const scope = { organizationId: "o", projectId: "p" };
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValueOnce(undefined);
  expect(await findStatusPageTargetError(scope, uuid(1), [uuid(2)])).toBe("Status page not found or access denied");
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: uuid(1) });
  (db as unknown as { select: jest.Mock }).select = jest.fn(() => ({ from: () => ({ where: async () => [] }) }));
  expect(await findStatusPageTargetError(scope, uuid(1), [uuid(2)])).toBe("A selected component is not on this status page.");
  (db as unknown as { select: jest.Mock }).select = jest.fn(() => ({ from: () => ({ where: async () => [{ id: uuid(2) }] }) }));
  expect(await findStatusPageTargetError(scope, uuid(1), [uuid(2), uuid(2)])).toBeNull();
});

it("reports a failed lookup as a publish failure instead of failing the resolve that already committed", async () => {
  const { publishSreResolutionToStatusPages } = await import("@/lib/status-page-incident-core");
  (db as unknown as { select: jest.Mock }).select = jest.fn(() => {
    throw new Error("connection lost");
  });
  const actor = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "org_owner" } };
  await expect(publishSreResolutionToStatusPages(actor, uuid(2), "Fixed")).resolves.toEqual({ published: [], failed: ["the linked status pages"], forbidden: false });
});

it("refuses an open post for a resolved SRE incident, checked under its row lock", async () => {
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: uuid(1), language: "en" });
  (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: uuid(2) });
  (db as unknown as { select: jest.Mock }).select = jest.fn(() => ({ from: () => ({ where: async () => [{ id: uuid(3) }] }) }));
  const insert = jest.fn();
  (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
    select: () => ({ from: () => ({ where: () => { const lock = async () => [{ status: "resolved", statusPageIncidentId: null }]; return { for: lock, orderBy: () => ({ for: lock }) }; } }) }),
    query: { incidents: { findFirst: async () => undefined } },
    insert,
  }));
  const result = await createIncident({
    statusPageId: uuid(1), sreIncidentId: uuid(2), name: "Outage", status: "investigating", impact: "minor",
    affectedComponentIds: [uuid(3)], componentStatus: "partial_outage", deliverNotifications: false,
  } as never);
  expect(result).toEqual({ success: false, message: "This incident is resolved. Post a resolved update or reopen the incident first." });
  expect(insert).not.toHaveBeenCalled();
});
