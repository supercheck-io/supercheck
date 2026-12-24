/** @jest-environment node */
const requireAuthContext = jest.fn();
jest.mock("@/lib/auth-context", () => {
  const actual = jest.requireActual("@/lib/auth-context");
  return { ...actual, requireAuthContext: () => requireAuthContext() };
});
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/queue-event-hub", () => ({ getQueueEventHub: jest.fn() }));
jest.mock("./route.helpers", () => ({
  fetchEventStatusReport: jest.fn(),
  fetchInitialStatusReport: jest.fn(),
  shouldStreamTestStatusEvent: jest.fn(),
}));

import { AuthError } from "@/lib/auth-context";
import { GET } from "./route";

const request = () =>
  new Request("http://localhost/api/test-status/events/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");

describe("GET /api/test-status/events/[testId] auth", () => {
  it("returns 403 when signed in but not permitted", async () => {
    requireAuthContext.mockRejectedValueOnce(new AuthError("no access", 403));
    expect((await GET(request())).status).toBe(403);
  });

  it("returns 403 when the role may not view runs, before any lookup", async () => {
    const rbac = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
    rbac.checkPermissionWithContext.mockReturnValueOnce(false);
    requireAuthContext.mockResolvedValueOnce({ organizationId: "o", project: { id: "p", userRole: "project_viewer" } });
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(rbac.checkPermissionWithContext).toHaveBeenCalledWith("job", "view", expect.objectContaining({ organizationId: "o" }));
  });

  it("returns 403 to a signed-in member who lost access to the project", async () => {
    requireAuthContext.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code: "PROJECT_ACCESS_DENIED" }));
    expect((await GET(request())).status).toBe(403);
  });

  it("returns 401 when unauthenticated", async () => {
    requireAuthContext.mockRejectedValueOnce(new AuthError("no session"));
    expect((await GET(request())).status).toBe(401);
  });
});
