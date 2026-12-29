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
const updateStatusPageIncident = jest.fn();
jest.mock("@/lib/status-page-incident-core", () => {
  const actual = jest.requireActual("@/lib/status-page-incident-core");
  return { ...actual, updateStatusPageIncident: (...a: unknown[]) => updateStatusPageIncident(...a) };
});

import { NextRequest } from "next/server";
import { POST } from "./route";

const id = "00000000-0000-4000-8000-000000000001";
const incidentId = "00000000-0000-4000-8000-0000000000a1";
const authCtx = { userId: "u1", organizationId: "o1", isCliAuth: true, project: { id: "p1", name: "P" } };
const post = (body: unknown, ids = { id, incidentId }, query = "") =>
  POST(new NextRequest(`http://localhost/x${query}`, { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve(ids) });
const row = { id: incidentId, statusPageId: id, name: "n", status: "resolved", resolvedAt: "t" };

describe("status page incident updates route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthContext.mockResolvedValue(authCtx);
    updateStatusPageIncident.mockResolvedValue({ success: true, message: "ok", incident: row });
  });

  it("401 without identity and 400 for bad ids or body", async () => {
    requireAuthContext.mockRejectedValueOnce(new FakeAuthError("Authentication required"));
    expect((await post({ status: "monitoring", message: "m" })).status).toBe(401);
    expect((await post({ status: "monitoring", message: "m" }, { id: "x", incidentId })).status).toBe(400);
    expect((await post({ status: "scheduled", message: "m" })).status).toBe(400);
    expect((await post({ status: "monitoring", message: "" })).status).toBe(400);
    expect(updateStatusPageIncident).not.toHaveBeenCalled();
  });

  it("posts an update as the caller without notifying by default", async () => {
    const response = await post({ status: "monitoring", message: "Fix rolling out" });
    expect(response.status).toBe(201);
    expect(updateStatusPageIncident).toHaveBeenCalledWith(authCtx, {
      incidentId, statusPageId: id, status: "monitoring", body: "Fix rolling out", deliverNotifications: false, restoreComponentStatus: false,
    }, { restoreWhenOpen: false });
  });

  it("resolving restores components like the dashboard unless told not to, and notify is opt-in", async () => {
    await post({ status: "resolved", message: "Done", notifySubscribers: true });
    expect(updateStatusPageIncident.mock.calls[0]![1]).toMatchObject({ status: "resolved", deliverNotifications: true, restoreComponentStatus: false });
    expect(updateStatusPageIncident.mock.calls[0]![2]).toEqual({ restoreWhenOpen: true });
    await post({ status: "resolved", message: "Done", restoreComponentStatus: false });
    expect(updateStatusPageIncident.mock.calls[1]![1]).toMatchObject({ restoreComponentStatus: false });
    expect(updateStatusPageIncident.mock.calls[1]![2]).toEqual({ restoreWhenOpen: false });
  });

  it("only applies to the status the caller saw, when it is given", async () => {
    await post({ status: "monitoring", message: "m" }, undefined, "?expectedStatus=identified");
    expect(updateStatusPageIncident.mock.calls[0]![2]).toEqual({ restoreWhenOpen: false, expectedStatus: "identified" });
    expect((await post({ status: "monitoring", message: "m" }, undefined, "?expectedStatus=open")).status).toBe(400);
    expect(updateStatusPageIncident).toHaveBeenCalledTimes(1);
  });

  it("rejects a NUL character in the message", async () => {
    expect((await post({ status: "monitoring", message: "a\u0000b" })).status).toBe(400);
    expect(updateStatusPageIncident).not.toHaveBeenCalled();
  });

  it("maps core failures: forbidden 403, not found 404, stale 409", async () => {
    updateStatusPageIncident.mockResolvedValueOnce({ success: false, forbidden: true, message: "Insufficient permissions" });
    expect((await post({ status: "monitoring", message: "m" })).status).toBe(403);
    updateStatusPageIncident.mockResolvedValueOnce({ success: false, message: "Incident not found or access denied" });
    expect((await post({ status: "monitoring", message: "m" })).status).toBe(404);
    updateStatusPageIncident.mockResolvedValueOnce({ success: false, message: "The public incident changed since it was read" });
    expect((await post({ status: "monitoring", message: "m" })).status).toBe(409);
  });

  it("answers 503 with Retry-After when the notification limiter is unavailable", async () => {
    const limit = { allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 60, unavailable: true };
    updateStatusPageIncident.mockResolvedValueOnce({ success: false, message: "Subscribers cannot be notified right now.", limit });
    const response = await post({ status: "monitoring", message: "m", notifySubscribers: true });
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("60");
  });
});
