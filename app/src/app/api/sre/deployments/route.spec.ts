/** @jest-environment node */
const mockListDeployments = jest.fn();
jest.mock("../_auth", () => ({
  requireSreApiPermissions: jest.fn(async () => ({ success: true, context: { userId: "u", organizationId: "o", project: { id: "p" } } })),
  requireSreSameOriginRequest: jest.fn(() => null),
}));
jest.mock("@/lib/sre/deployments", () => {
  const actual = jest.requireActual("@/lib/sre/deployments");
  return { ...actual, listDeployments: (...args: unknown[]) => mockListDeployments(...args), recordDeployment: jest.fn() };
});
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreDeploymentRateLimit: jest.fn(async () => ({ allowed: true })) }));

import { NextRequest } from "next/server";
import { GET } from "./route";

describe("GET /api/sre/deployments filters", () => {
  it("names unknown query parameters instead of answering with empty fieldErrors", async () => {
    const res = await GET(new NextRequest("http://localhost/api/sre/deployments?page=2&cursor=x&sort=asc&order=desc"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/^Invalid deployment filters: Unrecognized keys?: /);
    for (const key of ["page", "cursor", "sort", "order"]) expect(body.error).toContain(`"${key}"`);
    expect(body.formErrors).toHaveLength(1);
    expect(mockListDeployments).not.toHaveBeenCalled();
  });

  it("keeps field errors for a bad known parameter", async () => {
    const res = await GET(new NextRequest("http://localhost/api/sre/deployments?limit=0"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Invalid deployment filters");
    expect(body.fieldErrors.limit).toBeDefined();
  });

  it("lists with valid filters", async () => {
    mockListDeployments.mockResolvedValueOnce({ deployments: [], nextCursor: null });
    const res = await GET(new NextRequest("http://localhost/api/sre/deployments?limit=5"));
    expect(res.status).toBe(200);
    expect(mockListDeployments).toHaveBeenCalledWith({ organizationId: "o", projectId: "p" }, expect.objectContaining({ limit: 5 }));
  });
});
