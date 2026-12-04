/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const mockPermissions = jest.fn();
const mockSameOrigin = jest.fn();
const mockRateLimit = jest.fn();
const mockSave = jest.fn();
jest.mock("../../../_auth", () => ({
  requireSreApiPermissions: (...a: unknown[]) => mockPermissions(...a),
  requireSreSameOriginRequest: (...a: unknown[]) => mockSameOrigin(...a),
  requireSreIncidentUpdateRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/sre/postmortem-save", () => ({ savePostmortem: (...a: unknown[]) => mockSave(...a) }));

import { PUT } from "./route";

const context = { userId: "user-1", organizationId: "org-1", project: { id: "project-1" } };
const incidentId = "018f0000-0000-7000-8000-000000000004";
const call = (body: unknown, id = incidentId) =>
  PUT(
    new NextRequest(`https://app.example.com/api/sre/incidents/${incidentId}/postmortem`, {
      method: "PUT",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ id }) },
  );

describe("PUT /api/sre/incidents/[id]/postmortem", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSameOrigin.mockReturnValue(null);
    mockRateLimit.mockResolvedValue(null);
    mockPermissions.mockResolvedValue({ success: true, context });
  });

  it("requires update permission, not just view", async () => {
    mockPermissions.mockResolvedValue({ success: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
    expect((await call({ sections: { summary: "x" } })).status).toBe(403);
    expect(mockPermissions).toHaveBeenCalledWith([{ resource: "sre_incident", action: "update" }]);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("rejects a cross-origin request", async () => {
    mockSameOrigin.mockReturnValue(NextResponse.json({ error: "no" }, { status: 403 }));
    expect((await call({ sections: {} })).status).toBe(403);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ sections: { summary: "x".repeat(4001) } }],
    [{ sections: { summary: 5 } }],
    ["not json"],
  ])("rejects an invalid body %#", async (body) => {
    expect((await call(body)).status).toBe(400);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("rejects a malformed incident id", async () => {
    expect((await call({ sections: {} }, "nope")).status).toBe(400);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("answers 429 before saving", async () => {
    mockRateLimit.mockResolvedValue(NextResponse.json({ error: "slow" }, { status: 429 }));
    expect((await call({ sections: {} })).status).toBe(429);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("saves through the shared service with omitted sections defaulted to empty", async () => {
    mockSave.mockResolvedValue({ ok: true, postmortem: { sections: { summary: "It broke." } } });
    const res = await call({ sections: { summary: "It broke." } });
    expect(res.status).toBe(200);
    expect(mockSave).toHaveBeenCalledWith(
      { organizationId: "org-1", projectId: "project-1", userId: "user-1" },
      incidentId,
      { summary: "It broke.", impact: "", timeline: "", root_cause: "", contributing_factors: "", follow_ups: "" },
      undefined,
    );
  });

  it.each([
    [{ ok: false, code: "not_found", error: "gone" }, 404],
    [{ ok: false, code: "conflict", error: "not resolved" }, 409],
  ])("maps the service refusal %#", async (result, status) => {
    mockSave.mockResolvedValue(result);
    expect((await call({ sections: {} })).status).toBe(status);
  });

  it("answers 500 without leaking the error", async () => {
    mockSave.mockRejectedValue(new Error("db password"));
    const res = await call({ sections: {} });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db password");
  });

  it("passes expectedUpdatedAt to the save and answers 409 when it is stale", async () => {
    mockSave.mockResolvedValue({ ok: false, code: "conflict", stale: true, error: "changed" });
    const res = await call({ sections: { summary: "x" }, expectedUpdatedAt: "2026-12-01T10:00:00.000Z" });
    expect(res.status).toBe(409);
    expect(mockSave.mock.calls[0][3]).toBe("2026-12-01T10:00:00.000Z");
  });

  it("rejects a non-string expectedUpdatedAt", async () => {
    expect((await call({ sections: {}, expectedUpdatedAt: 5 })).status).toBe(400);
    expect(mockSave).not.toHaveBeenCalled();
  });
});
