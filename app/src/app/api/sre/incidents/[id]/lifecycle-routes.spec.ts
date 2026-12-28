/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const lifecycle = { resolveIncident: jest.fn(), acknowledgeIncident: jest.fn(), assignIncident: jest.fn() };
jest.mock("@/lib/sre/incident-lifecycle", () => ({
  MAX_RESOLUTION_SUMMARY_LENGTH: 2000,
  resolveIncident: (...a: unknown[]) => lifecycle.resolveIncident(...a),
  acknowledgeIncident: (...a: unknown[]) => lifecycle.acknowledgeIncident(...a),
  assignIncident: (...a: unknown[]) => lifecycle.assignIncident(...a),
}));
const publishSreResolutionToStatusPages = jest.fn();
jest.mock("@/lib/status-page-incident-core", () => ({
  ...jest.requireActual("@/lib/status-page-incident-core"),
  publishSreResolutionToStatusPages: (...a: unknown[]) => publishSreResolutionToStatusPages(...a),
}));
let allowed = true;
let rateLimit: { allowed: boolean; resetTime?: number } = { allowed: true };
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ error: jest.fn() }) }));
const requirePermissions = jest.fn();
jest.mock("../../_auth", () => ({
  requireSreSameOriginRequest: jest.fn(() => null),
  requireSreIncidentUpdateRateLimit: () =>
    Promise.resolve(
      rateLimit.allowed
        ? null
        : NextResponse.json({ error: "Too many" }, { status: 429, headers: { "Retry-After": "12" } }),
    ),
  requireSreApiPermissions: (...args: unknown[]) => {
    requirePermissions(...args);
    return allowed
      ? { success: true, context: { organizationId: "org-1", userId: "user-1", project: { id: "project-1" } } }
      : { success: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  },
}));

import { POST as acknowledge } from "./acknowledge/route";
import { POST as assign } from "./assign/route";
import { POST as resolve } from "./resolve/route";

const id = "018f0000-0000-7000-8000-0000000000d1";
const params = { params: Promise.resolve({ id }) };
const post = (body?: unknown) =>
  new NextRequest("https://example.com/x", { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const scope = { organizationId: "org-1", projectId: "project-1", userId: "user-1" };

beforeEach(() => {
  jest.clearAllMocks();
  allowed = true;
  rateLimit = { allowed: true };
});

describe("incident lifecycle routes", () => {
  it("require sre_incident update and stop before any data operation when denied", async () => {
    allowed = false;
    expect((await resolve(post({ comment: "ok" }), params)).status).toBe(403);
    expect((await acknowledge(post(), params)).status).toBe(403);
    expect((await assign(post({ assigneeUserId: null }), params)).status).toBe(403);
    expect(requirePermissions).toHaveBeenCalledWith([{ resource: "sre_incident", action: "update" }]);
    expect(Object.values(lifecycle).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });

  it("returns 429 with Retry-After and skips the write when rate limited", async () => {
    rateLimit = { allowed: false, resetTime: Date.now() + 12_000 };
    for (const response of [
      await resolve(post({ comment: "ok" }), params),
      await acknowledge(post(), params),
      await assign(post({ assigneeUserId: null }), params),
    ]) {
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    expect(Object.values(lifecycle).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });

  it("returns a JSON 500 when the write throws", async () => {
    lifecycle.acknowledgeIncident.mockRejectedValueOnce(new Error("db down"));
    lifecycle.resolveIncident.mockRejectedValueOnce(new Error("db down"));
    lifecycle.assignIncident.mockRejectedValueOnce(new Error("db down"));
    for (const response of [
      await acknowledge(post(), params),
      await resolve(post({ comment: "ok" }), params),
      await assign(post({ assigneeUserId: null }), params),
    ]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to update incident" });
    }
  });

  it("says who has an incident that is acknowledged already", async () => {
    lifecycle.acknowledgeIncident.mockResolvedValueOnce({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: false, autoAssigned: false, acknowledgedBy: "Sam" });
    expect(await (await acknowledge(post(), params)).json()).toMatchObject({ success: true, alreadyAcknowledged: true, acknowledgedBy: "Sam", message: "Already acknowledged by Sam" });
  });

  it("lowercases the incident id and assignee id before calling the lifecycle", async () => {
    const upper = { params: Promise.resolve({ id: id.toUpperCase() }) };
    lifecycle.acknowledgeIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true, autoAssigned: false });
    lifecycle.resolveIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true });
    lifecycle.assignIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true });
    await acknowledge(post(), upper);
    expect(lifecycle.acknowledgeIncident).toHaveBeenCalledWith(scope, id, undefined, undefined);
    const run = "018f0000-0000-7000-8000-0000000000f1";
    await acknowledge(new NextRequest(`https://example.com/x?runId=${run}`, { method: "POST" }), params);
    expect(lifecycle.acknowledgeIncident).toHaveBeenLastCalledWith(scope, id, run, undefined);
    await acknowledge(new NextRequest("https://example.com/x?opening=2026-01-02T10%3A00%3A00.654Z", { method: "POST" }), params);
    expect(lifecycle.acknowledgeIncident).toHaveBeenLastCalledWith(scope, id, undefined, "2026-01-02T10:00:00.654Z");
    lifecycle.acknowledgeIncident.mockClear();
    expect((await acknowledge(new NextRequest("https://example.com/x?runId=nope", { method: "POST" }), params)).status).toBe(400);
    expect((await acknowledge(new NextRequest("https://example.com/x?opening=nope", { method: "POST" }), params)).status).toBe(400);
    expect(lifecycle.acknowledgeIncident).not.toHaveBeenCalled();
    await resolve(post({ comment: "ok" }), upper);
    expect(lifecycle.resolveIncident).toHaveBeenCalledWith(scope, id, "ok", undefined);
    await assign(post({ assigneeUserId: id.toUpperCase() }), upper);
    expect(lifecycle.assignIncident).toHaveBeenCalledWith(scope, id, id, "assignee");
  });

  it("assign maps conflict to 409 and words the message by role", async () => {
    lifecycle.assignIncident.mockResolvedValueOnce({ ok: false, code: "conflict", error: "Incident is resolved" });
    expect((await assign(post({ assigneeUserId: null }), params)).status).toBe(409);
    lifecycle.assignIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true });
    const commander = await (await assign(post({ assigneeUserId: id, role: "commander" }), params)).json();
    expect(commander.message).toBe("Incident #3 commander set");
    const cleared = await (await assign(post({ assigneeUserId: null, role: "commander" }), params)).json();
    expect(cleared.message).toBe("Incident #3 commander cleared");
  });

  it("resolve accepts the legacy comment field and the new resolutionSummary field", async () => {
    lifecycle.resolveIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true });
    expect((await resolve(post({ comment: " fixed " }), params)).status).toBe(200);
    expect(lifecycle.resolveIncident).toHaveBeenLastCalledWith(scope, id, "fixed", undefined);
    await resolve(post({ resolutionSummary: "rolled back" }), params);
    expect(lifecycle.resolveIncident).toHaveBeenLastCalledWith(scope, id, "rolled back", undefined);
  });

  it("resolve is for the opening the form shows, and says when the incident opened again", async () => {
    const send = (opening: string) => resolve(new NextRequest(`https://example.com/x?opening=${encodeURIComponent(opening)}`, { method: "POST", body: JSON.stringify({ comment: "fixed", publishToStatusPages: true }) }), params);
    lifecycle.resolveIncident.mockResolvedValueOnce({ ok: false, code: "conflict", error: "This incident opened again. Refresh to see it" });
    const refused = await send("2026-01-02T10:00:00.654Z");
    expect(lifecycle.resolveIncident).toHaveBeenLastCalledWith(scope, id, "fixed", "2026-01-02T10:00:00.654Z");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "This incident opened again. Refresh to see it" });
    expect(publishSreResolutionToStatusPages).not.toHaveBeenCalled();
    lifecycle.resolveIncident.mockClear();
    expect((await send("nope")).status).toBe(400);
    expect(lifecycle.resolveIncident).not.toHaveBeenCalled();
  });

  it("resolve publishes to linked status pages only when the body asks and the call resolved it", async () => {
    lifecycle.resolveIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true });
    const plain = await (await resolve(post({ comment: "fixed" }), params)).json();
    expect(plain).not.toHaveProperty("statusPages");
    expect(publishSreResolutionToStatusPages).not.toHaveBeenCalled();

    publishSreResolutionToStatusPages.mockResolvedValue({ published: ["Public status"], failed: ["Enterprise status"], forbidden: false });
    const body = await (await resolve(post({ comment: "fixed", publishToStatusPages: true }), params)).json();
    expect(publishSreResolutionToStatusPages).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1", organizationId: "org-1" }), id, "fixed");
    expect(body).toMatchObject({
      success: true,
      statusPages: { published: ["Public status"], failed: ["Enterprise status"], forbidden: false },
      statusPageMessage: "Resolution posted to Public status",
      warning: "The resolution could not be posted to Enterprise status. Post it from the status page.",
    });

    publishSreResolutionToStatusPages.mockClear();
    lifecycle.resolveIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: false });
    await resolve(post({ comment: "fixed", publishToStatusPages: true }), params);
    expect(publishSreResolutionToStatusPages).not.toHaveBeenCalled();
    expect((await resolve(post({ comment: "fixed", publishToStatusPages: "yes" }), params)).status).toBe(400);
  });

  it("resolve rejects a missing or oversized summary with 400", async () => {
    expect((await resolve(post({}), params)).status).toBe(400);
    const tooLong = await resolve(post({ comment: "x".repeat(2001) }), params);
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error).toMatch(/must be 2000 characters or fewer/);
    expect((await resolve(new NextRequest("https://example.com/x", { method: "POST", body: "{" }), params)).status).toBe(400);
    expect(lifecycle.resolveIncident).not.toHaveBeenCalled();
  });

  it("maps domain failures to 404, 409 and 400", async () => {
    lifecycle.acknowledgeIncident.mockResolvedValueOnce({ ok: false, code: "not_found", error: "Incident not found or access denied" });
    expect((await acknowledge(post(), params)).status).toBe(404);
    lifecycle.acknowledgeIncident.mockResolvedValueOnce({ ok: false, code: "conflict", error: "Incident is already resolved" });
    expect((await acknowledge(post(), params)).status).toBe(409);
    lifecycle.assignIncident.mockResolvedValueOnce({ ok: false, code: "invalid", error: "Assignee must be an editor or admin of this project" });
    const response = await assign(post({ assigneeUserId: "018f0000-0000-7000-8000-0000000000e1" }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Assignee must be an editor or admin of this project" });
  });

  it("assign validates the body and passes role through", async () => {
    expect((await assign(post({ assigneeUserId: "nope" }), params)).status).toBe(400);
    const badRole = await assign(post({ assigneeUserId: null, role: "owner" }), params);
    expect(badRole.status).toBe(400);
    expect((await badRole.json()).error).toBe('role must be "assignee" or "commander"');
    lifecycle.assignIncident.mockResolvedValue({ ok: true, incident: { id, incidentNumber: 3, title: "t" }, changed: true });
    const assignee = "018f0000-0000-7000-8000-0000000000e1";
    expect((await assign(post({ assigneeUserId: assignee, role: "commander" }), params)).status).toBe(200);
    expect(lifecycle.assignIncident).toHaveBeenCalledWith(scope, id, assignee, "commander");
  });
});
