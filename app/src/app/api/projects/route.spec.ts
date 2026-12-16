/** @jest-environment node */
import { NextRequest } from "next/server";
import { GET, POST } from "./route";
import { requireUserAuthContext } from "@/lib/auth-context";
import { withMemberCounts } from "@/lib/project-member-counts";
import { getSelectableProjects, getUserProjects } from "@/lib/session";
import { hasPermissionForUser, getUserRole } from "@/lib/rbac/middleware";
import { insertWithinPlanLimit } from "@/lib/middleware/plan-limit-lock";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/session", () => ({ getSelectableProjects: jest.fn(), getUserProjects: jest.fn() }));
jest.mock("@/lib/project-context", () => ({ getCurrentProjectContext: jest.fn(async () => ({ id: "invited-project", organizationId: "11111111-1111-4111-8111-111111111111" })) }));
jest.mock("@/lib/rbac/middleware", () => ({ hasPermissionForUser: jest.fn(), getUserRole: jest.fn() }));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/project-member-counts", () => ({
  withMemberCounts: jest.fn(async (list: Array<{ id: string }>) => list.map((p) => ({ ...p, membersCount: p.id === "invited-project" ? 3 : 1 }))),
}));
jest.mock("@/lib/middleware/plan-limit-lock", () => ({ insertWithinPlanLimit: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkProjectLimit: jest.fn() }));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error { constructor(message: string, readonly reason: string) { super(message); } }
  return { subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() }, SubscriptionAccessDeniedError };
});
beforeEach(() => {
  jest.clearAllMocks();
  (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "user", organizationId: "11111111-1111-4111-8111-111111111111", isCliAuth: false });
  (hasPermissionForUser as jest.Mock).mockResolvedValue(true);
  (getSelectableProjects as jest.Mock).mockResolvedValue([{ id: "home-project", organizationId: "home" }, { id: "invited-project", organizationId: "11111111-1111-4111-8111-111111111111" }]);
  (getUserProjects as jest.Mock).mockResolvedValue([{ id: "invited-project", organizationId: "11111111-1111-4111-8111-111111111111" }]);
});
it("lists home and invited projects for browser selection", async () => {
  const response = await GET(new NextRequest("https://app.supercheck.io/api/projects"));
  expect(response.status).toBe(200);
  expect((await response.json()).data).toHaveLength(2);
  expect(getSelectableProjects).toHaveBeenCalledWith("user"); expect(getUserProjects).not.toHaveBeenCalled();
});
it("lists only the active organization's projects for the organization page", async () => {
  const response = await GET(new NextRequest("https://app.supercheck.io/api/projects?scope=organization"));
  expect(response.status).toBe(200);
  expect((await response.json()).data).toEqual([{ id: "invited-project", organizationId: "11111111-1111-4111-8111-111111111111" }]);
  expect(hasPermissionForUser).toHaveBeenCalledWith("user", "project", "view", { organizationId: "11111111-1111-4111-8111-111111111111" });
  expect(getUserProjects).toHaveBeenCalledWith("user", "11111111-1111-4111-8111-111111111111"); expect(getSelectableProjects).not.toHaveBeenCalled();
});
it("keeps CLI listing scoped to its token organization", async () => {
  (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "user", organizationId: "11111111-1111-4111-8111-111111111111", isCliAuth: true });
  const response = await GET(new NextRequest("https://app.supercheck.io/api/projects"));
  expect(response.status).toBe(200);
  expect(getUserProjects).toHaveBeenCalledWith("user", "11111111-1111-4111-8111-111111111111"); expect(getSelectableProjects).not.toHaveBeenCalled();
});
it("checks explicit organization permissions before listing projects", async () => {
  (hasPermissionForUser as jest.Mock).mockResolvedValue(false);
  expect((await GET(new NextRequest("https://app.supercheck.io/api/projects?organizationId=22222222-2222-4222-8222-222222222222"))).status).toBe(403);
  expect(getUserProjects).not.toHaveBeenCalled(); expect(getSelectableProjects).not.toHaveBeenCalled();
});
it("returns 402 with the denial code, not 500, when creating a project without a subscription", async () => {
  (getUserRole as jest.Mock).mockResolvedValue("org_owner");
  (subscriptionService.blockUntilSubscribed as jest.Mock).mockRejectedValue(new SubscriptionAccessDeniedError("Subscription required", "subscription_required"));
  const response = await POST(new NextRequest("https://app.supercheck.io/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "P", organizationId: "11111111-1111-4111-8111-111111111111" }) }));
  expect(response.status).toBe(402);
  expect(await response.json()).toEqual({ error: "Subscription required", code: "subscription_required" });
});
it("treats an empty organizationId as the active organization", async () => {
  (getUserRole as jest.Mock).mockResolvedValue("org_owner");
  const res = await POST(new NextRequest("https://app.supercheck.io/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "P", organizationId: "" }) }));
  expect(res.status).not.toBe(400);
  expect(getUserRole).toHaveBeenCalledWith("user", "11111111-1111-4111-8111-111111111111");
});

it("answers 400, not a database error, for a malformed organizationId", async () => {
  expect((await GET(new NextRequest("https://app.supercheck.io/api/projects?organizationId=bad"))).status).toBe(400);
  const post = await POST(new NextRequest("https://app.supercheck.io/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "P", organizationId: "bad" }) }));
  expect(post.status).toBe(400);
  expect(getUserRole).not.toHaveBeenCalled(); expect(hasPermissionForUser).not.toHaveBeenCalled();
  for (const organizationId of [123, false, {}, []]) {
    const res = await POST(new NextRequest("https://app.supercheck.io/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "P", organizationId }) }));
    expect(res.status).toBe(400);
  }
});

it("omits membersCount unless includeMemberCounts=1 is requested", async () => {
  const plain = await (await GET(new NextRequest("https://app.supercheck.io/api/projects?organizationId=11111111-1111-4111-8111-111111111111"))).json();
  expect(plain.data).toEqual([{ id: "invited-project", organizationId: "11111111-1111-4111-8111-111111111111" }]);
  expect(withMemberCounts).not.toHaveBeenCalled();
});
it("includes a per-project membersCount in the browser and organization-scoped listings when requested", async () => {
  const browser = await (await GET(new NextRequest("https://app.supercheck.io/api/projects?includeMemberCounts=1"))).json();
  expect(browser.data.map((p: { membersCount: number }) => p.membersCount)).toEqual([1, 3]);
  const scoped = await (await GET(new NextRequest("https://app.supercheck.io/api/projects?organizationId=11111111-1111-4111-8111-111111111111&includeMemberCounts=1"))).json();
  expect(scoped.data).toEqual([{ id: "invited-project", organizationId: "11111111-1111-4111-8111-111111111111", membersCount: 3 }]);
});
it("refuses an emoji or < in a new project name with the rule, before any write", async () => {
  for (const name of ["Shop 😀", "a<b"]) {
    const response = await POST(new NextRequest("https://app.supercheck.io/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/letters, numbers, spaces, hyphens and underscores/);
  }
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});

it("maps a duplicate slug to 409, not 500", async () => {
  (subscriptionService.blockUntilSubscribed as jest.Mock).mockResolvedValue(undefined);
  (insertWithinPlanLimit as jest.Mock).mockRejectedValue(Object.assign(new Error("dup"), { cause: { code: "23505" } }));
  const response = await POST(new NextRequest("https://app.supercheck.io/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "P", slug: "taken" }) }));
  expect(response.status).toBe(409);
});
