/** @jest-environment node */
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { GET } from "./route";

const mockWhere = jest.fn();
const mockSelect = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: (...args: unknown[]) => mockSelect(...args) } }));
jest.mock("../_auth", () => ({
  requireSreApiPermissions: jest.fn(async () => ({
    success: true,
    context: { organizationId: "org-1", userId: "user-1", project: { id: "project-1" } },
  })),
}));

describe("incident number lookup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const query = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: mockWhere.mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([{ id: "incident-uuid", incidentNumber: 42, confidenceScore: "0.2500" }]),
    };
    mockSelect.mockReturnValue(query);
  });

  it("filters by incident number together with organization and project before the result limit", async () => {
    const response = await GET(new NextRequest("https://example.com/api/sre/incidents?incidentNumber=42"));
    expect(response.status).toBe(200);
    const query = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]);
    expect(query.params).toEqual(["org-1", "project-1", 42]);
    expect(await response.json()).toEqual({ success: true, truncated: false, incidents: [{ id: "incident-uuid", incidentNumber: 42, confidenceScore: 0.25, rootCauseSummary: null, statusLabel: "Unknown" }] });
  });

  it("orders by updatedAt then id so the 500-row cap is deterministic", async () => {
    const orderBy = jest.fn().mockReturnThis();
    mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), groupBy: jest.fn().mockReturnThis(), orderBy, limit: jest.fn().mockResolvedValue([]) });
    await GET(new NextRequest("https://example.com/api/sre/incidents"));
    const sqls = orderBy.mock.calls[0].map((o: unknown) => new PgDialect().sqlToQuery(o as never).sql);
    expect(sqls).toEqual(['"sre_incidents"."updated_at" desc', '"sre_incidents"."id" desc']);
  });

  it("reports truncation and returns only the first 500 rows when more exist", async () => {
    const limit = jest.fn().mockResolvedValue(Array.from({ length: 501 }, (_, i) => ({ id: `i${i}`, incidentNumber: i })));
    mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), groupBy: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), limit });
    const body = await (await GET(new NextRequest("https://example.com/api/sre/incidents"))).json();
    expect(limit).toHaveBeenCalledWith(501);
    expect(body.truncated).toBe(true);
    expect(body.incidents).toHaveLength(500);
  });

  it.each(["0", "-1", "1.5", "abc", "2147483648", "9007199254740992"])("rejects invalid incident number %s before querying", async (number) => {
    const response = await GET(new NextRequest(`https://example.com/api/sre/incidents?incidentNumber=${number}`));
    expect(response.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("filters unresolved incidents in SQL together with tenant scope", async () => {
    const response = await GET(new NextRequest("https://example.com/api/sre/incidents?status=open"));
    expect(response.status).toBe(200);
    const query = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]);
    expect(query.params).toEqual(["org-1", "project-1", "resolved"]);
    expect(query.sql).toContain('<>');
  });

  it.each(["triggered", "resolved", "verifying"])("preserves exact status filter %s", async (status) => {
    expect((await GET(new NextRequest(`https://example.com/api/sre/incidents?status=${status}`))).status).toBe(200);
    expect(new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]).params).toEqual(["org-1", "project-1", status]);
  });

  it("rejects unknown statuses before querying", async () => {
    expect((await GET(new NextRequest("https://example.com/api/sre/incidents?status=invalid"))).status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("filters by assignee with tenant scope, resolving me and unassigned", async () => {
    const me = "https://example.com/api/sre/incidents?assignee=me";
    expect((await GET(new NextRequest(me))).status).toBe(200);
    expect(new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]).params).toEqual(["org-1", "project-1", "user-1"]);
    expect((await GET(new NextRequest("https://example.com/api/sre/incidents?assignee=unassigned"))).status).toBe(200);
    expect(new PgDialect().sqlToQuery(mockWhere.mock.calls[1][0]).sql).toContain("is null");
    expect((await GET(new NextRequest("https://example.com/api/sre/incidents?assignee=someone"))).status).toBe(400);
  });
});
