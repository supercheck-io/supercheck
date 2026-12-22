/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";

let serviceRows: unknown[] = [];
const where = jest.fn();
const chain: Record<string, jest.Mock> = {};
chain.from = jest.fn(() => chain);
chain.where = where.mockImplementation(() => chain);
chain.orderBy = jest.fn(() => chain);
// First select (service) ends at limit; dependency select also ends at limit.
chain.limit = jest.fn(async () => serviceRows);
const health = { health: "healthy", healthScore: 1, explanation: "1 of 1 linked monitor is up.", activeIncidentCount: 0, firingAlertCount: 0 };
const findHealth = jest.fn(async (_scope: unknown) => health);
jest.mock("@/lib/sre/service-health", () => ({ getServiceHealth: (scope: unknown) => findHealth(scope) }));
jest.mock("@/utils/db", () => ({
  db: { select: () => chain },
}));
let allowed = true;
jest.mock("../../_auth", () => ({
  requireSreApiPermissions: jest.fn(async () =>
    allowed
      ? { success: true, context: { organizationId: "org-1", project: { id: "project-1" } } }
      : { success: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) }),
}));
import { requireSreApiPermissions } from "../../_auth";
import { GET } from "./route";

const id = "018f0000-0000-7000-8000-0000000000a1";
const call = (value = id) => GET(new NextRequest("https://example.com/x"), { params: Promise.resolve({ id: value }) });

beforeEach(() => {
  allowed = true;
  serviceRows = [];
  jest.clearAllMocks();
});

describe("GET /api/sre/services/[id]", () => {
  it("requires sre_service view and reads nothing when denied", async () => {
    allowed = false;
    expect((await call()).status).toBe(403);
    expect(requireSreApiPermissions).toHaveBeenCalledWith([{ resource: "sre_service", action: "view" }]);
    expect(where).not.toHaveBeenCalled();
  });

  it("rejects a malformed id", async () => {
    expect((await call("nope")).status).toBe(400);
  });

  it("returns 404 for a service outside this organization and project", async () => {
    expect((await call()).status).toBe(404);
    expect(new PgDialect().sqlToQuery(where.mock.calls[0][0]).params).toEqual([id, "org-1", "project-1"]);
    expect(findHealth).not.toHaveBeenCalled();
  });

  it("returns the service with its health and dependencies", async () => {
    serviceRows = [{ id, name: "api" }];
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, service: { id, name: "api" }, health });
    expect(findHealth).toHaveBeenCalledWith({ organizationId: "org-1", projectId: "project-1", serviceId: id });
  });
});

it("looks up a canonical UUID that is not RFC 4122 and answers 404 when it is missing, like other routes", async () => {
  const canonical = "11111111-1111-1111-1111-111111111111";
  expect((await call(canonical)).status).toBe(404);
  expect(new PgDialect().sqlToQuery(where.mock.calls[0][0]).params).toEqual([canonical, "org-1", "project-1"]);
});
