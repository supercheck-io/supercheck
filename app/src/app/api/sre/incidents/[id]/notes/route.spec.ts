/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const mockPermissions = jest.fn();
const mockSameOrigin = jest.fn();
const mockRateLimit = jest.fn();
const mockAddUpdate = jest.fn();
jest.mock("../../../_auth", () => ({
  requireSreApiPermissions: (...a: unknown[]) => mockPermissions(...a),
  requireSreSameOriginRequest: (...a: unknown[]) => mockSameOrigin(...a),
  requireSreIncidentUpdateRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
jest.mock("@/lib/sre/incident-lifecycle", () => ({
  MAX_INCIDENT_UPDATE_LENGTH: 2000,
  addIncidentUpdate: (...a: unknown[]) => mockAddUpdate(...a),
}));

import { POST } from "./route";

const context = { userId: "user-1", organizationId: "org-1", project: { id: "project-1" } };
const incidentId = "018f0000-0000-7000-8000-000000000004";
const request = (body: unknown) =>
  new NextRequest(`https://app.example.com/api/sre/incidents/${incidentId}/notes`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const call = (body: unknown, id = incidentId) => POST(request(body), { params: Promise.resolve({ id }) });

describe("POST /api/sre/incidents/[id]/notes", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSameOrigin.mockReturnValue(null);
    mockRateLimit.mockResolvedValue(null);
    mockPermissions.mockResolvedValue({ success: true, context });
  });

  it("requires update permission and returns the auth response untouched", async () => {
    mockPermissions.mockResolvedValue({ success: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
    expect((await call({ text: "hi" })).status).toBe(403);
    expect(mockPermissions).toHaveBeenCalledWith([{ resource: "sre_incident", action: "update" }]);
    expect(mockAddUpdate).not.toHaveBeenCalled();
  });

  it("rejects a cross-origin request", async () => {
    mockSameOrigin.mockReturnValue(NextResponse.json({ error: "no" }, { status: 403 }));
    expect((await call({ text: "hi" })).status).toBe(403);
    expect(mockAddUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [{ text: "" }],
    [{ text: "   " }],
    [{ text: "x".repeat(2001) }],
    [{}],
    ["not json"],
  ])("rejects an invalid body %#", async (body) => {
    expect((await call(body)).status).toBe(400);
    expect(mockAddUpdate).not.toHaveBeenCalled();
  });

  it("rejects a malformed incident id", async () => {
    expect((await call({ text: "hi" }, "nope")).status).toBe(400);
    expect(mockAddUpdate).not.toHaveBeenCalled();
  });

  it("answers 429 from the rate limiter before writing", async () => {
    mockRateLimit.mockResolvedValue(NextResponse.json({ error: "slow" }, { status: 429 }));
    expect((await call({ text: "hi" })).status).toBe(429);
    expect(mockAddUpdate).not.toHaveBeenCalled();
  });

  it("adds the note scoped to the caller's organization and project", async () => {
    mockAddUpdate.mockResolvedValue({ ok: true, incident: { id: incidentId, incidentNumber: 7, title: "T" } });
    const res = await call({ text: "  Rolled back  " });
    expect(res.status).toBe(200);
    expect(mockAddUpdate).toHaveBeenCalledWith({ organizationId: "org-1", projectId: "project-1", userId: "user-1" }, incidentId, "Rolled back", undefined);
    expect(await res.json()).toMatchObject({ success: true, message: "Note added to incident #7" });
  });

  it("passes the note's own id on, and refuses one that is no id", async () => {
    mockAddUpdate.mockResolvedValue({ ok: true, incident: { id: incidentId, incidentNumber: 7, title: "T" } });
    expect((await call({ text: "Rolled back", requestId: incidentId.toUpperCase() })).status).toBe(200);
    expect(mockAddUpdate).toHaveBeenCalledWith(expect.anything(), incidentId, "Rolled back", incidentId);
    expect((await call({ text: "Rolled back", requestId: "nope" })).status).toBe(400);
    expect(mockAddUpdate).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for an incident outside the project", async () => {
    mockAddUpdate.mockResolvedValue({ ok: false, code: "not_found", error: "Incident not found or access denied" });
    expect((await call({ text: "hi" })).status).toBe(404);
  });

  it("answers 500 without leaking the error", async () => {
    mockAddUpdate.mockRejectedValue(new Error("db password"));
    const res = await call({ text: "hi" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db password");
  });
});
