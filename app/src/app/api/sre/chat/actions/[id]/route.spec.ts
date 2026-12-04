/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

jest.mock("@/app/api/sre/_auth", () => ({
  requireSreSameOriginRequest: jest.fn(() => null),
  requireSreSubscription: jest.fn(async () => null),
}));
jest.mock("@/lib/deletion/org-state", () => ({
  permissionDeniedResponse: jest.fn(async (_org: string, message: string) => NextResponse.json({ error: message }, { status: 403 })),
}));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true), getImpersonationState: jest.fn(async () => "none") }));
jest.mock("@/sre/lib/feature-gates", () => ({ isSreEnabled: jest.fn(() => true) }));
jest.mock("@/lib/sre/copilot-actions", () => {
  class CopilotActionError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return { CopilotActionError, decideCopilotAction: jest.fn(), getCopilotAction: jest.fn() };
});

import { GET, POST } from "./route";
import { requireSreSameOriginRequest } from "@/app/api/sre/_auth";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext, getImpersonationState } from "@/lib/rbac/middleware";
import { CopilotActionError, decideCopilotAction, getCopilotAction } from "@/lib/sre/copilot-actions";

const id = "0190e2a4-0000-7000-8000-000000000001";
const params = (value = id) => ({ params: Promise.resolve({ id: value }) });
const post = (body: unknown, contentType = "application/json") =>
  new NextRequest(`http://localhost/api/sre/chat/actions/${id}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": contentType } });
const context = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole: "project_editor" } };

beforeEach(() => {
  jest.clearAllMocks();
  (requireProjectContext as jest.Mock).mockResolvedValue(context);
  (decideCopilotAction as jest.Mock).mockResolvedValue({ id, status: "succeeded" });
  (getImpersonationState as jest.Mock).mockResolvedValue("none");
});

it("refuses a cross-site request before reading anything", async () => {
  (requireSreSameOriginRequest as jest.Mock).mockReturnValueOnce(NextResponse.json({ error: "Forbidden" }, { status: 403 }));
  expect((await POST(post({ decision: "confirm" }), params())).status).toBe(403);
  expect(requireProjectContext).not.toHaveBeenCalled();
  expect(decideCopilotAction).not.toHaveBeenCalled();
});

it("refuses users who cannot use Copilot", async () => {
  (checkPermissionWithContext as jest.Mock).mockReturnValueOnce(false);
  expect((await GET(new NextRequest(`http://localhost/x`), params())).status).toBe(403);
  expect(getCopilotAction).not.toHaveBeenCalled();
});

it("confirms with the session's own context; the body cannot carry anything else", async () => {
  const response = await POST(post({ decision: "confirm" }), params());
  expect(response.status).toBe(200);
  expect(decideCopilotAction).toHaveBeenCalledWith(context, id, "confirm");
  expect((await POST(post({ decision: "confirm", tool: "delete_maintenance_window" }), params())).status).toBe(400);
  expect((await POST(post({ decision: "confirm" }), params("not-a-uuid"))).status).toBe(404);
});

it.each([["impersonated", 403], ["unknown", 503]])("refuses to confirm when impersonation state is %s", async (state, status) => {
  (getImpersonationState as jest.Mock).mockResolvedValueOnce(state);
  expect((await POST(post({ decision: "confirm" }), params())).status).toBe(status);
  expect(decideCopilotAction).not.toHaveBeenCalled();
});

it("lets an impersonating admin cancel, which changes nothing", async () => {
  (getImpersonationState as jest.Mock).mockResolvedValue("impersonated");
  expect((await POST(post({ decision: "cancel" }), params())).status).toBe(200);
  expect(decideCopilotAction).toHaveBeenCalledWith(context, id, "cancel");
});

it("maps a decided or expired action to 409", async () => {
  (decideCopilotAction as jest.Mock).mockRejectedValueOnce(new CopilotActionError("conflict", "This action was already decided."));
  const response = await POST(post({ decision: "confirm" }), params());
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "This action was already decided.", code: "conflict" });
});

it("accepts JSON only", async () => {
  expect((await POST(post({ decision: "confirm" }, "text/plain"), params())).status).toBe(415);
  expect(decideCopilotAction).not.toHaveBeenCalled();
});

it("returns 404 for an action that is not the caller's", async () => {
  (getCopilotAction as jest.Mock).mockResolvedValueOnce(null);
  expect((await GET(new NextRequest(`http://localhost/x`), params())).status).toBe(404);
});
