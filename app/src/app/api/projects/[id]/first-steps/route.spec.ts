/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

jest.mock("@/lib/setup/route-guard", () => ({ guardProject: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSetupReadRateLimit: jest.fn() }));
jest.mock("@/lib/first-run/first-steps", () => ({ getFirstSteps: jest.fn() }));

import { GET } from "./route";
import { getFirstSteps } from "@/lib/first-run/first-steps";
import { guardProject } from "@/lib/setup/route-guard";
import { checkSetupReadRateLimit } from "@/lib/sre/sre-rate-limiter";

const ID = "11111111-1111-4111-8111-111111111111";
const get = () => GET(new NextRequest(`http://localhost/api/projects/${ID}/first-steps`), { params: Promise.resolve({ id: ID }) });

beforeEach(() => jest.clearAllMocks());

describe("GET /api/projects/[id]/first-steps", () => {
  it("reads nothing for someone who may not see the project", async () => {
    (guardProject as jest.Mock).mockResolvedValue(NextResponse.json({ error: "no" }, { status: 404 }));
    expect((await get()).status).toBe(404);
    expect(guardProject).toHaveBeenCalledWith(expect.anything(), ID, { resource: "project", action: "view" }, checkSetupReadRateLimit);
    expect(getFirstSteps).not.toHaveBeenCalled();
  });

  it("returns the steps for the caller's context, and a plain 500 when they can't be read", async () => {
    const ctx = { project: { id: ID } };
    (guardProject as jest.Mock).mockResolvedValue({ userId: "u1", ctx });
    (getFirstSteps as jest.Mock).mockResolvedValue({ visible: false });
    expect(await (await get()).json()).toEqual({ visible: false });
    expect(getFirstSteps).toHaveBeenCalledWith(ctx);
    jest.spyOn(console, "error").mockImplementation(() => {});
    (getFirstSteps as jest.Mock).mockRejectedValue(new Error("secret"));
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
  });
});
