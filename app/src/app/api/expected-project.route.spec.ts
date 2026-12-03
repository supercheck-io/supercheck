/**
 * Monitor, job and notification channel forms send the project they opened in as
 * `x-supercheck-project-id`. When another tab switched the active project, each write route
 * answers 409 before anything is stored. With the active project, or no header, the route goes on to
 * its next step, the same-origin check, which the spec stubs to stop the request there.
 */
jest.mock("next/headers", () => ({ headers: jest.fn() }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/rbac/unified-auth", () => ({ getUnifiedAuthContext: jest.fn() }));
jest.mock("@/lib/deletion/org-state", () => ({ isOrgPendingDeletion: jest.fn().mockResolvedValue(false), permissionDeniedResponse: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: jest.fn() }));
// Route modules pull in S3 and queue clients at import; none of them runs before the project check.
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: jest.fn() }));
jest.mock("@/lib/queue", () => ({}));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), insert: jest.fn(), update: jest.fn(), transaction: jest.fn(), query: {} } }));

import { NextRequest } from "next/server";
import { headers } from "next/headers";
import { getCachedAuthSession } from "@/lib/session-cache";
import { getUnifiedAuthContext } from "@/lib/rbac/unified-auth";
import { db } from "@/utils/db";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { POST as createMonitor } from "./monitors/route";
import { PUT as updateMonitor } from "./monitors/[id]/route";
import { POST as createJob } from "./jobs/route";
import { POST as createChannel } from "./notification-providers/route";
import { PUT as updateChannel } from "./notification-providers/[id]/route";

const ID = "018f0000-0000-7000-8000-000000000001";
const params = { params: Promise.resolve({ id: ID }) };
const request = (path: string, method: string) =>
  new NextRequest(`http://localhost${path}`, { method, body: "{}", headers: { origin: "http://localhost" } });

const writes: Array<[string, () => Promise<Response>]> = [
  ["POST /api/monitors", () => createMonitor(request("/api/monitors", "POST"))],
  ["PUT /api/monitors/[id]", () => updateMonitor(request(`/api/monitors/${ID}`, "PUT"), params)],
  ["POST /api/jobs", () => createJob(request("/api/jobs", "POST"))],
  ["POST /api/notification-providers", () => createChannel(request("/api/notification-providers", "POST"))],
  ["PUT /api/notification-providers/[id]", () => updateChannel(request(`/api/notification-providers/${ID}`, "PUT"), params)],
];

describe.each(writes)("%s expected project", (_name, call) => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    (requireSessionSameOrigin as jest.Mock).mockReturnValue(Response.json({ error: "past project check" }, { status: 418 }));
    (getCachedAuthSession as jest.Mock).mockResolvedValue({ session: { token: "t" }, user: { id: "u1" } });
    (getUnifiedAuthContext as jest.Mock).mockResolvedValue({
      isValid: true, userId: "u1", projectId: "project-a", projectName: "A", organizationId: "org-1", organizationRole: "org_owner", projectRole: null,
    });
  });

  const withExpected = (expected?: string) =>
    (headers as jest.Mock).mockResolvedValue({ get: (name: string) => (name === "x-supercheck-project-id" ? (expected ?? null) : null) });

  it("answers 409 and writes nothing when the active project differs", async () => {
    withExpected("project-b");
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("Project changed in another tab");
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(requireSessionSameOrigin).not.toHaveBeenCalled();
  });

  it("goes past the project check when the expected project is the active one", async () => {
    withExpected("project-a");
    expect((await call()).status).toBe(418);
    expect(requireSessionSameOrigin).toHaveBeenCalledTimes(1);
  });

  it("goes past the project check when no expected project is sent (API clients)", async () => {
    withExpected(undefined);
    expect((await call()).status).toBe(418);
    expect(requireSessionSameOrigin).toHaveBeenCalledTimes(1);
  });
});
