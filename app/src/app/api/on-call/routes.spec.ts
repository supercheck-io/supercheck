/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const context = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "project_admin" } };
const mockAuth = jest.fn();
jest.mock("@/app/api/sre/_auth", () => ({
  requireSreApiPermissions: (...args: unknown[]) => mockAuth(...args),
  requireSreSameOriginRequest: (request: Request) => (request.headers.get("origin") === "https://evil.example" ? new Response(null, { status: 403 }) : null),
}));
jest.mock("@/lib/deletion/org-state", () => ({
  permissionDeniedResponse: jest.fn(async (_org: string, message: string) => NextResponse.json({ error: message }, { status: 403 })),
}));
jest.mock("@/lib/on-call/manage", () => Object.fromEntries(
  ["setUpOnCall", "createSchedule", "listSchedules", "updateSchedule", "removeCover", "scheduleCalendar", "sendTestPage", "pageLog", "recentPages", "addCover", "escalateNow", "passTo", "incidentPaging", "saveDefaultSettings", "whoIsPagedFor"].map((name) => [name, jest.fn(async () => ({ ok: true, from: name }))]),
));

import * as manage from "@/lib/on-call/manage";

import { POST as moveOn } from "../sre/incidents/[id]/paging/route";
import { POST as cover } from "./schedules/[id]/covers/route";
import { GET as recent } from "../mobile/on-call/pages/route";
import { GET as log } from "./pages/route";
import { POST as test } from "./policies/[id]/test/route";
import { DELETE as uncover } from "./schedules/[id]/covers/[coverId]/route";
import { GET as calendar } from "./schedules/[id]/calendar/route";
import { PATCH } from "./schedules/[id]/route";
import { GET, POST } from "./schedules/route";
import { PUT as saveDefaultSettings } from "./settings/default/route";
import { GET as whoIsPaged } from "./who-is-paged/route";
import { POST as setUp } from "./setup/route";

const ID = "01A00000-0000-7000-8000-000000000001";
const params = (values: Record<string, string>) => ({ params: Promise.resolve(values) });
const request = (method: string, body?: unknown, url = "http://localhost/x", headers = {}) => new NextRequest(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.mockResolvedValue({ success: true, context });
});

it("asks for the right permission and passes the caller, ids and body on", async () => {
  expect((await GET(request("GET"), params({}))).status).toBe(200);
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "view" }]);
  expect((await POST(request("POST", { name: "x" }), params({}))).status).toBe(201);
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "configure" }]);
  expect(manage.createSchedule).toHaveBeenCalledWith(context, { name: "x" });
  expect((await setUp(request("POST", { waitMinutes: 5 }), params({}))).status).toBe(201);
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "configure" }]);
  expect(manage.setUpOnCall).toHaveBeenCalledWith(context, { waitMinutes: 5 });
  await PATCH(request("PATCH", { name: "y" }), params({ id: ID }));
  expect(manage.updateSchedule).toHaveBeenCalledWith(context, ID.toLowerCase(), { name: "y" });
  await uncover(request("DELETE"), params({ id: ID, coverId: ID }));
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "update" }]);
  expect((await test(request("POST"), params({ id: ID }))).status).toBe(202);
  await log(request("GET", undefined, "http://localhost/x?limit=10"), params({}));
  expect(manage.pageLog).toHaveBeenCalledWith(context, 10);
  await calendar(request("GET", undefined, "http://localhost/x?from=2026-12-01T00:00:00.000Z"), params({ id: ID }));
  expect(manage.scheduleCalendar).toHaveBeenCalledWith(context, ID.toLowerCase(), { from: "2026-12-01T00:00:00.000Z", to: undefined });
});

it("asks who is paged as someone who may see incidents, with the query as sent", async () => {
  expect((await whoIsPaged(request("GET", undefined, `http://localhost/x?severity=sev2&monitorId=${ID}`), params({}))).status).toBe(200);
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "view" }]);
  expect(manage.whoIsPagedFor).toHaveBeenCalledWith(context, { severity: "sev2", monitorId: ID });
});

it("stops at a missing sign-in, another site, a bad id and a bad body", async () => {
  expect((await POST(request("POST", {}, undefined, { origin: "https://evil.example" }), params({}))).status).toBe(403);
  expect((await PATCH(request("PATCH", {}), params({ id: "nope" }))).status).toBe(400);
  expect((await POST(new NextRequest("http://localhost/x", { method: "POST", body: "{" }), params({}))).status).toBe(400);
  mockAuth.mockResolvedValue({ success: false, response: NextResponse.json({}, { status: 401 }) });
  expect((await GET(request("GET"), params({}))).status).toBe(401);
  for (const call of [manage.createSchedule, manage.updateSchedule, manage.listSchedules]) expect(call).not.toHaveBeenCalled();
});

it("moves a page on, passes it to a person, and refuses anything else", async () => {
  await moveOn(request("POST", { action: "escalate", position: 2 }), params({ id: ID }));
  expect(manage.escalateNow).toHaveBeenCalledWith(context, ID.toLowerCase(), 2, undefined);
  await moveOn(request("POST", { action: "pass", userId: "u2" }), params({ id: ID }));
  expect(manage.passTo).toHaveBeenCalledWith(context, ID.toLowerCase(), "u2", { runId: undefined, position: undefined });
  const runId = "018f0000-0000-7000-8000-0000000000f1";
  await moveOn(request("POST", { action: "escalate", position: 2, runId }), params({ id: ID }));
  expect(manage.escalateNow).toHaveBeenLastCalledWith(context, ID.toLowerCase(), 2, runId);
  await moveOn(request("POST", { action: "pass", userId: "u2", runId, position: 0 }), params({ id: ID }));
  expect(manage.passTo).toHaveBeenLastCalledWith(context, ID.toLowerCase(), "u2", { runId, position: 0 });
  expect((await moveOn(request("POST", { action: "pass", userId: "u2", runId: "nope" }), params({ id: ID }))).status).toBe(400);
  expect((await moveOn(request("POST", { action: "pass", userId: "u2", position: -1 }), params({ id: ID }))).status).toBe(400);
  expect((await moveOn(request("POST", { action: "escalate" }), params({ id: ID }))).status).toBe(400);
});

it("refuses a CLI token caller changing the organization's default severities", async () => {
  mockAuth.mockResolvedValue({ success: true, context: { ...context, isCliAuth: true } });
  expect((await saveDefaultSettings(request("PUT", { severities: ["sev1"] }), params({}))).status).toBe(403);
  expect(manage.saveDefaultSettings).not.toHaveBeenCalled();
});

it("saves the default severities, refuses cross-origin requests and passes a 403 through", async () => {
  expect((await saveDefaultSettings(request("PUT", { severities: ["sev1"] }), params({}))).status).toBe(200);
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "configure" }]);
  expect(manage.saveDefaultSettings).toHaveBeenCalledWith(context, { severities: ["sev1"] });
  expect((await saveDefaultSettings(request("PUT", { severities: ["sev1"] }, undefined, { origin: "https://evil.example" }), params({}))).status).toBe(403);
  expect(manage.saveDefaultSettings).toHaveBeenCalledTimes(1);
  mockAuth.mockResolvedValue({ success: false, response: NextResponse.json({ error: "forbidden" }, { status: 403 }) });
  expect((await saveDefaultSettings(request("PUT", { severities: ["sev1"] }), params({}))).status).toBe(403);
  expect(manage.saveDefaultSettings).toHaveBeenCalledTimes(1);
  mockAuth.mockResolvedValue({ success: true, context });
  jest.mocked(manage.saveDefaultSettings).mockResolvedValueOnce({ ok: false, code: "forbidden", error: "Only organization owners and admins can change on-call schedules and the default severities" });
  expect((await saveDefaultSettings(request("PUT", { severities: ["sev1"] }), params({}))).status).toBe(403);
});

it("gives the phone the recent pages of a project only to someone who may see its incidents", async () => {
  expect((await recent(request("GET"), params({}))).status).toBe(200);
  expect(mockAuth).toHaveBeenLastCalledWith([{ resource: "sre_incident", action: "view" }]);
  expect(manage.recentPages).toHaveBeenCalledWith(context);
  mockAuth.mockResolvedValue({ success: false, response: NextResponse.json({ error: "no" }, { status: 403 }) });
  expect((await recent(request("GET"), params({}))).status).toBe(403);
  expect(manage.recentPages).toHaveBeenCalledTimes(1);
});

it("passes on the shift a cover form showed, apart from the cover itself", async () => {
  await cover(request("POST", { userId: "u" }, "http://localhost/x?shownUserId=&shownFrom=a"), params({ id: ID }));
  expect(manage.addCover).toHaveBeenCalledWith(context, ID.toLowerCase(), { userId: "u" }, { shownUserId: "", shownFrom: "a" });
});
