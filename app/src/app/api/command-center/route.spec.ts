/** @jest-environment node */
const mockAuth = jest.fn();
const mockCan = jest.fn();
const mockHome = jest.fn();
const mockUptime = jest.fn();
jest.mock("@/lib/auth-context", () => ({ ...jest.requireActual("@/lib/auth-context"), requireAuthContext: () => mockAuth() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...args: unknown[]) => mockCan(...args) }));
jest.mock("@/lib/command-center/load", () => ({ getCommandCenter: (...args: unknown[]) => mockHome(...args), getProjectUptime: (...args: unknown[]) => mockUptime(...args) }));

import { GET as home } from "./route";
import { GET as uptime } from "./uptime/route";

const context = { userId: "u1", organizationId: "o1", project: { id: "p1" } };

describe.each([["home", home, mockHome], ["uptime", uptime, mockUptime]])("GET %s", (_name, GET, load) => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockAuth.mockResolvedValue(context);
    mockCan.mockReturnValue(true);
    load.mockResolvedValue({ answer: 1 });
  });
  afterEach(() => jest.restoreAllMocks());

  it("answers for the caller's own project, and is never cached", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ answer: 1 });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(load).toHaveBeenCalledWith(context);
  });

  it("reads nothing without access to the project", async () => {
    mockCan.mockReturnValue(false);
    expect((await GET()).status).toBe(403);
    expect(load).not.toHaveBeenCalled();
  });

  it("asks someone who is not signed in to sign in", async () => {
    mockAuth.mockRejectedValue(new Error("Authentication required"));
    expect((await GET()).status).toBe(401);
  });

  it("does not send or log what a failed query contained", async () => {
    load.mockRejectedValue(new Error("Failed query: secret-value"));
    const response = await GET();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret-value");
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain("secret-value");
  });
});

it("does not tell a CLI token about the person's other projects", async () => {
  mockAuth.mockResolvedValue({ ...context, isCliAuth: true });
  mockCan.mockReturnValue(true);
  mockHome.mockClear();
  expect((await home()).status).toBe(403);
  expect(mockHome).not.toHaveBeenCalled();
});
