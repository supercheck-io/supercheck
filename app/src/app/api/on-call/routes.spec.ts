/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const context = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "project_admin" } };
const mockAuth = jest.fn();
jest.mock("@/app/api/sre/_auth", () => ({
  requireSreApiPermissions: (...args: unknown[]) => mockAuth(...args),
  requireSreSameOriginRequest: (request: Request) => (request.headers.get("origin") === "https://evil.example" ? new Response(null, { status: 403 }) : null),
}));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: jest.fn() }));
jest.mock("@/lib/on-call/manage", () => Object.fromEntries(
  ["createSchedule", "listSchedules", "updateSchedule", "removeCover", "scheduleCalendar", "sendTestPage", "pageLog", "escalateNow", "passTo", "incidentPaging"].map((name) => [name, jest.fn(async () => ({ ok: true, from: name }))]),
));

import * as manage from "@/lib/on-call/manage";

import { POST as moveOn } from "../sre/incidents/[id]/paging/route";
import { GET as log } from "./pages/route";
import { POST as test } from "./policies/[id]/test/route";
import { DELETE as uncover } from "./schedules/[id]/covers/[coverId]/route";
import { GET as calendar } from "./schedules/[id]/calendar/route";
import { PATCH } from "./schedules/[id]/route";
import { GET, POST } from "./schedules/route";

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
  expect(manage.escalateNow).toHaveBeenCalledWith(context, ID.toLowerCase(), 2);
  await moveOn(request("POST", { action: "pass", userId: "u2" }), params({ id: ID }));
  expect(manage.passTo).toHaveBeenCalledWith(context, ID.toLowerCase(), "u2");
  expect((await moveOn(request("POST", { action: "escalate" }), params({ id: ID }))).status).toBe(400);
});
