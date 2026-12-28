/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

jest.mock("@/lib/setup/route-guard", () => ({ ...jest.requireActual("@/lib/setup/route-guard"), guardProject: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ requireAuth: jest.fn(), resolveProjectPermissionContext: jest.fn(), checkPermissionWithContext: jest.fn() }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSetupAddressRateLimit: jest.fn() }));
jest.mock("@/lib/first-run/address", () => ({ addressProblem: jest.fn() }));

import { POST } from "./route";
import { addressProblem } from "@/lib/first-run/address";
import { guardProject } from "@/lib/setup/route-guard";
import { checkSetupAddressRateLimit } from "@/lib/sre/sre-rate-limiter";

const ID = "11111111-1111-4111-8111-111111111111";
const post = (body: unknown) =>
  POST(new NextRequest(`http://localhost/api/projects/${ID}/setup/address`, { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: ID }) });

beforeEach(() => {
  jest.clearAllMocks();
  (guardProject as jest.Mock).mockResolvedValue({ userId: "u1", ctx: {} });
  (addressProblem as jest.Mock).mockResolvedValue(null);
});

describe("POST /api/projects/[id]/setup/address", () => {
  it("needs the right to create monitors, and is rate limited, before any lookup", async () => {
    (guardProject as jest.Mock).mockResolvedValue(NextResponse.json({ error: "no" }, { status: 403 }));
    expect((await post({ url: "https://example.com" })).status).toBe(403);
    expect(guardProject).toHaveBeenCalledWith(expect.anything(), ID, { resource: "monitor", action: "create" }, checkSetupAddressRateLimit);
    expect(addressProblem).not.toHaveBeenCalled();
  });

  it("answers 200 for a good address and 422 with the reason for a bad one", async () => {
    expect((await post({ url: "https://example.com" })).status).toBe(200);
    (addressProblem as jest.Mock).mockResolvedValue("We can't find nope.example. Check the spelling.");
    const res = await post({ url: "https://nope.example" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "We can't find nope.example. Check the spelling." });
  });

  it.each([{}, { url: "not a url" }, { url: "https://example.com", extra: 1 }])("422 for %j, without a lookup", async (body) => {
    expect((await post(body)).status).toBe(422);
    expect(addressProblem).not.toHaveBeenCalled();
  });

  it("500 on an unexpected failure, without its text", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    (addressProblem as jest.Mock).mockRejectedValue(new Error("secret"));
    const res = await post({ url: "https://example.com" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
  });
});
