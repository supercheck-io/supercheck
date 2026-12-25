/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({
  requireAuth: jest.fn(),
  getImpersonationState: jest.fn(),
  resolveProjectPermissionContext: jest.fn(),
  checkPermissionWithContext: jest.fn(),
}));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSetupReadRateLimit: jest.fn(), checkSetupPersonaRateLimit: jest.fn() }));
jest.mock("@/lib/setup/setup-state", () => ({ getUserPreferences: jest.fn(), setUserPersona: jest.fn() }));
jest.mock("@/lib/setup/setup-email-choice", () => ({ saveSetupEmailChoice: jest.fn() }));

import { GET, PUT } from "./route";
import { getImpersonationState, requireAuth } from "@/lib/rbac/middleware";
import { checkSetupPersonaRateLimit, checkSetupReadRateLimit } from "@/lib/sre/sre-rate-limiter";
import { saveSetupEmailChoice } from "@/lib/setup/setup-email-choice";
import { getUserPreferences, setUserPersona } from "@/lib/setup/setup-state";

const req = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/me/preferences", { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });

beforeEach(() => {
  jest.clearAllMocks();
  (requireAuth as jest.Mock).mockResolvedValue({ userId: "u1" });
  (getImpersonationState as jest.Mock).mockResolvedValue("none");
  (saveSetupEmailChoice as jest.Mock).mockResolvedValue(undefined);
  (checkSetupReadRateLimit as jest.Mock).mockResolvedValue({ allowed: true, remaining: 1 });
  (checkSetupPersonaRateLimit as jest.Mock).mockResolvedValue({ allowed: true, remaining: 1 });
  (getUserPreferences as jest.Mock).mockResolvedValue({ persona: "qa", seen: true });
  (setUserPersona as jest.Mock).mockImplementation(async (_u: string, persona: string | null) => ({ persona, seen: true }));
});

describe("GET /api/me/preferences", () => {
  it("returns the caller's preferences", async () => {
    const res = await GET(req("GET"));
    expect(await res.json()).toEqual({ persona: "qa", seen: true });
    expect(getUserPreferences).toHaveBeenCalledWith("u1");
  });
  it("401 anonymous or bearer, 429 limited, 500 on failure", async () => {
    (requireAuth as jest.Mock).mockRejectedValueOnce(new Error("Authentication required"));
    expect((await GET(req("GET"))).status).toBe(401);
    expect((await GET(req("GET", undefined, { authorization: "Bearer t" }))).status).toBe(401);
    (checkSetupReadRateLimit as jest.Mock).mockResolvedValueOnce({ allowed: false, remaining: 0, resetTime: Date.now() + 1000 });
    expect((await GET(req("GET"))).status).toBe(429);
    jest.spyOn(console, "error").mockImplementation(() => {});
    (getUserPreferences as jest.Mock).mockRejectedValueOnce(new Error("db"));
    expect((await GET(req("GET"))).status).toBe(500);
  });
});

describe("PUT /api/me/preferences", () => {
  it("saves a persona for the session user only", async () => {
    const res = await PUT(req("PUT", { persona: "sre" }));
    expect(await res.json()).toEqual({ persona: "sre", seen: true });
    expect(setUserPersona).toHaveBeenCalledWith("u1", "sre");
  });
  it("accepts null (skip) and ignores a body userId by rejecting it", async () => {
    expect((await PUT(req("PUT", { persona: null }))).status).toBe(200);
    expect((await PUT(req("PUT", { persona: "qa", userId: "victim" }))).status).toBe(400);
    expect(setUserPersona).toHaveBeenCalledTimes(1);
  });
  it("uses the effective (impersonated) user", async () => {
    (requireAuth as jest.Mock).mockResolvedValue({ userId: "eff" });
    (getImpersonationState as jest.Mock).mockResolvedValue("impersonated");
    await PUT(req("PUT", { persona: "leader" }));
    expect(setUserPersona).toHaveBeenCalledWith("eff", "leader");
  });
  it("saves the setup email answer for the session user, and nothing when it was not asked", async () => {
    await PUT(req("PUT", { persona: null }));
    expect(saveSetupEmailChoice).not.toHaveBeenCalled();
    for (const setupEmails of [true, false]) {
      expect((await PUT(req("PUT", { persona: "qa", setupEmails }))).status).toBe(200);
      expect(saveSetupEmailChoice).toHaveBeenLastCalledWith("u1", setupEmails);
    }
    expect((await PUT(req("PUT", { persona: "qa", setupEmails: "yes" }))).status).toBe(400);
    expect(saveSetupEmailChoice).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])("rejects impersonated setupEmails=%s without marking the question answered", async (setupEmails) => {
    (getImpersonationState as jest.Mock).mockResolvedValue("impersonated");
    const response = await PUT(req("PUT", { persona: "qa", setupEmails }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "impersonated" });
    expect(saveSetupEmailChoice).not.toHaveBeenCalled();
    expect(setUserPersona).not.toHaveBeenCalled();
  });
  it("keeps the question open when the answer cannot be saved or attributed", async () => {
    (getImpersonationState as jest.Mock).mockResolvedValueOnce("unknown");
    expect((await PUT(req("PUT", { persona: "qa", setupEmails: false }))).status).toBe(503);
    expect(saveSetupEmailChoice).not.toHaveBeenCalled();
    jest.spyOn(console, "error").mockImplementation(() => {});
    (saveSetupEmailChoice as jest.Mock).mockRejectedValueOnce(new Error("db"));
    expect((await PUT(req("PUT", { persona: "qa", setupEmails: false }))).status).toBe(500);
    expect(setUserPersona).not.toHaveBeenCalled();
  });
  it("400 for unknown persona and bad JSON, 413 when large", async () => {
    expect((await PUT(req("PUT", { persona: "ceo" }))).status).toBe(400);
    expect((await PUT(req("PUT", "{nope"))).status).toBe(400);
    expect((await PUT(req("PUT", { persona: "x".repeat(70 * 1024) }))).status).toBe(413);
  });
  it("401, 429, 503, 500", async () => {
    (requireAuth as jest.Mock).mockRejectedValueOnce(new Error("Authentication required"));
    expect((await PUT(req("PUT", { persona: "qa" }))).status).toBe(401);
    expect((await PUT(req("PUT", { persona: "qa" }, { authorization: "Bearer t" }))).status).toBe(401);
    (checkSetupPersonaRateLimit as jest.Mock).mockResolvedValueOnce({ allowed: false, remaining: 0, resetTime: Date.now() + 1000 });
    expect((await PUT(req("PUT", { persona: "qa" }))).status).toBe(429);
    (checkSetupPersonaRateLimit as jest.Mock).mockResolvedValueOnce({ allowed: false, remaining: 0, unavailable: true });
    expect((await PUT(req("PUT", { persona: "qa" }))).status).toBe(503);
    jest.spyOn(console, "error").mockImplementation(() => {});
    (setUserPersona as jest.Mock).mockRejectedValueOnce(new Error("db"));
    expect((await PUT(req("PUT", { persona: "qa" }))).status).toBe(500);
  });
});
