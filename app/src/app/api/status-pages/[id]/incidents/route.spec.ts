/** @jest-environment node */
jest.mock("@/lib/deletion/org-state", () => ({
  permissionDeniedResponse: async (_org: unknown, message: string) => Response.json({ error: message }, { status: 403 }),
}));
jest.mock("@/utils/db", () => ({ db: {} }));
const requireAuthContext = jest.fn();
class FakeAuthError extends Error {}
jest.mock("@/lib/auth-context", () => ({
  authErrorStatus: (e: unknown) => ((e as { status?: number })?.status === 403 ? 403 : 401),
  requireAuthContext: (...a: unknown[]) => requireAuthContext(...a),
  isAuthError: (e: unknown) => e instanceof FakeAuthError,
}));
const createStatusPageIncident = jest.fn();
jest.mock("@/lib/status-page-incident-core", () => {
  const actual = jest.requireActual("@/lib/status-page-incident-core");
  return { ...actual, createStatusPageIncident: (...a: unknown[]) => createStatusPageIncident(...a) };
});

import { NextRequest } from "next/server";
import { POST } from "./route";

const id = "00000000-0000-4000-8000-000000000001";
const componentId = "00000000-0000-4000-8000-0000000000c1";
const authCtx = { userId: "u1", organizationId: "o1", isCliAuth: true, project: { id: "p1", name: "P" } };
const params = (pageId = id) => ({ params: Promise.resolve({ id: pageId }) });
const post = (body: unknown, pageId = id) =>
  POST(new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify(body) }), params(pageId));
const base = { name: "API down", componentIds: [componentId] };
const row = { id: "i1", statusPageId: id, name: "API down", status: "investigating", impact: "minor", createdAt: "t", resolvedAt: null };

describe("status page incidents route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthContext.mockResolvedValue(authCtx);
    createStatusPageIncident.mockResolvedValue({ success: true, message: "ok", incident: row });
  });

  it("401 without identity and 400 for a bad page id or body", async () => {
    requireAuthContext.mockRejectedValueOnce(new FakeAuthError("Authentication required"));
    expect((await post(base)).status).toBe(401);
    expect((await post(base, "nope")).status).toBe(400);
    expect((await post({ ...base, extra: 1 })).status).toBe(400);
    expect((await post({ name: "x", componentIds: [] })).status).toBe(400);
    expect(createStatusPageIncident).not.toHaveBeenCalled();
  });

  it("posts with the caller's context and never notifies unless asked", async () => {
    const response = await post(base);
    expect(response.status).toBe(201);
    expect((await response.json()).incident.id).toBe("i1");
    expect(createStatusPageIncident).toHaveBeenCalledWith(
      authCtx,
      expect.objectContaining({
        statusPageId: id,
        status: "investigating",
        impact: "minor",
        componentStatus: "degraded_performance",
        deliverNotifications: false,
        affectedComponentIds: [componentId],
      }),
    );
    await post({ ...base, notifySubscribers: true, impact: "critical" });
    expect(createStatusPageIncident.mock.calls[1]![1]).toMatchObject({ deliverNotifications: true, componentStatus: "major_outage" });
  });

  it("links the post to the team's own incident", async () => {
    const sreIncidentId = "00000000-0000-4000-8000-0000000000d1";
    expect((await post({ ...base, sreIncidentId })).status).toBe(201);
    expect(createStatusPageIncident.mock.calls[0]![1]).toMatchObject({ sreIncidentId });
    expect((await post({ ...base, sreIncidentId: "nope" })).status).toBe(400);
  });

  it("requires an explicit componentStatus for impact none", async () => {
    expect((await post({ ...base, impact: "none" })).status).toBe(400);
    expect((await post({ ...base, impact: "none", componentStatus: "operational" })).status).toBe(201);
  });

  it("a retrospective is posted resolved with its times", async () => {
    await post({ ...base, startedAt: "2026-12-01T10:00:00Z", resolvedAt: "2026-12-01T11:00:00Z" });
    const sent = createStatusPageIncident.mock.calls[0]![1];
    expect(sent.status).toBe("resolved");
    expect(sent.startedAt).toEqual(new Date("2026-12-01T10:00:00Z"));
    expect(sent.resolvedAt).toEqual(new Date("2026-12-01T11:00:00Z"));
    expect(sent.deliverNotifications).toBe(false);
  });

  it("rejects a NUL character in the name", async () => {
    expect((await post({ ...base, name: "API\u0000down" })).status).toBe(400);
    expect(createStatusPageIncident).not.toHaveBeenCalled();
  });

  it("rejects times without an offset", async () => {
    expect((await post({ ...base, startedAt: "2026-12-01T10:00:00", resolvedAt: "2026-12-01T11:00:00Z" })).status).toBe(400);
    expect(createStatusPageIncident).not.toHaveBeenCalled();
  });

  it("maps core failures: forbidden 403, not found 404, invalid 400", async () => {
    createStatusPageIncident.mockResolvedValueOnce({ success: false, forbidden: true, message: "Insufficient permissions" });
    expect((await post(base)).status).toBe(403);
    createStatusPageIncident.mockResolvedValueOnce({ success: false, message: "Status page not found or access denied" });
    expect((await post(base)).status).toBe(404);
    createStatusPageIncident.mockResolvedValueOnce({ success: false, message: "startedAt must be before resolvedAt" });
    expect((await post(base)).status).toBe(400);
  });

  it("answers 429 with Retry-After when the page's notification limit is spent", async () => {
    const limit = { allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90 };
    createStatusPageIncident.mockResolvedValueOnce({ success: false, message: "Too many", limit });
    const response = await post({ ...base, notifySubscribers: true });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("90");
  });
});
