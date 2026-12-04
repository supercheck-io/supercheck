/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const mockPermissions = jest.fn();
const mockSameOrigin = jest.fn();
const mockRateLimit = jest.fn();
const mockEdit = jest.fn();
jest.mock("../../_auth", () => ({
  requireSreApiPermissions: (...a: unknown[]) => mockPermissions(...a),
  requireSreSameOriginRequest: (...a: unknown[]) => mockSameOrigin(...a),
  requireSreIncidentUpdateRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/sre/incident-edit", () => ({
  INCIDENT_EDIT_STATUSES: ["triggered", "investigating", "identified", "recommendations_ready", "user_applying_fix", "verifying", "resolved"],
  INCIDENT_SEVERITIES: ["sev1", "sev2", "sev3", "sev4"],
  editIncident: (...a: unknown[]) => mockEdit(...a),
}));

import { PATCH } from "./route";

const context = { userId: "user-1", organizationId: "org-1", project: { id: "project-1" } };
const incidentId = "018f0000-0000-7000-8000-000000000004";
const serviceId = "018f0000-0000-7000-8000-000000000005";
const actor = { organizationId: "org-1", projectId: "project-1", userId: "user-1" };
const call = (body: unknown, id = incidentId) =>
  PATCH(
    new NextRequest(`https://app.example.com/api/sre/incidents/${incidentId}`, {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ id }) },
  );

describe("PATCH /api/sre/incidents/[id]", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSameOrigin.mockReturnValue(null);
    mockRateLimit.mockResolvedValue(null);
    mockPermissions.mockResolvedValue({ success: true, context });
  });

  it("requires update permission", async () => {
    mockPermissions.mockResolvedValue({ success: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
    expect((await call({ status: "identified" })).status).toBe(403);
    expect(mockPermissions).toHaveBeenCalledWith([{ resource: "sre_incident", action: "update" }]);
    expect(mockEdit).not.toHaveBeenCalled();
  });

  it("rejects a cross-origin request", async () => {
    mockSameOrigin.mockReturnValue(NextResponse.json({ error: "no" }, { status: 403 }));
    expect((await call({ status: "identified" })).status).toBe(403);
    expect(mockEdit).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ status: "closed" }],
    [{ severity: "sev9" }],
    [{ title: "" }],
    [{ primaryServiceId: "not-a-uuid" }],
    [{ status: "identified", organizationId: "other" }],
    ["not json"],
  ])("rejects an invalid body %#", async (body) => {
    expect((await call(body)).status).toBe(400);
    expect(mockEdit).not.toHaveBeenCalled();
  });

  it("rejects a malformed incident id", async () => {
    expect((await call({ status: "identified" }, "nope")).status).toBe(400);
    expect(mockEdit).not.toHaveBeenCalled();
  });

  it("answers 429 before editing", async () => {
    mockRateLimit.mockResolvedValue(NextResponse.json({ error: "slow" }, { status: 429 }));
    expect((await call({ status: "identified" })).status).toBe(429);
    expect(mockEdit).not.toHaveBeenCalled();
  });

  it("edits through the shared service, scoped to the caller's project", async () => {
    mockEdit.mockResolvedValue({ success: true, changed: true, incident: { id: incidentId, incidentNumber: 7, title: "T" }, message: "Incident #7 updated" });
    const res = await call({ status: "identified", primaryServiceId: serviceId.toUpperCase() });
    expect(res.status).toBe(200);
    expect(mockEdit).toHaveBeenCalledWith(actor, { id: incidentId, status: "identified", primaryServiceId: serviceId });
    expect(await res.json()).toMatchObject({ success: true, changed: true });
  });

  it("reports a no-op edit as changed false", async () => {
    mockEdit.mockResolvedValue({ success: true, changed: false, incident: { id: incidentId, incidentNumber: 7, title: "T" }, message: "No changes to save" });
    expect(await (await call({ status: "identified" })).json()).toMatchObject({ changed: false });
  });

  it.each([
    [{ success: false, error: "gone", notFound: true }, 404],
    [{ success: false, error: "changed", stale: true }, 409],
    [{ success: false, error: "source open", conflict: true }, 409],
    [{ success: false, error: "Use Resolve", fieldErrors: { status: ["x"] } }, 400],
  ])("maps the service refusal %#", async (result, status) => {
    mockEdit.mockResolvedValue(result);
    const res = await call({ status: "resolved" });
    expect(res.status).toBe(status);
  });

  it("answers 500 without leaking the error", async () => {
    mockEdit.mockRejectedValue(new Error("db password"));
    const res = await call({ status: "identified" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db password");
  });
});
