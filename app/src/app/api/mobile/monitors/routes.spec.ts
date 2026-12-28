/** @jest-environment node */
const mockContext = jest.fn();
const mockAllowed = jest.fn();
const mockDays = jest.fn();
const mockCheck = jest.fn();
class mockAuthError extends Error {}
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: () => mockContext(),
  isAuthError: (error: unknown) => error instanceof mockAuthError,
  authErrorResponse: () => new Response(null, { status: 401 }),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...args: unknown[]) => mockAllowed(...args) }));
jest.mock("@/lib/monitor-day", () => ({ getMonitorDays: (...args: unknown[]) => mockDays(...args) }));
jest.mock("@/lib/mobile/check", () => ({ getMobileCheck: (...args: unknown[]) => mockCheck(...args) }));

import { GET as getCheck } from "./[id]/checks/[checkId]/route";
import { GET as getDays } from "./day/route";

const id = "01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c";
const context = { organizationId: "org", project: { id: "project" } };
const days = (ids: string) => getDays(new Request(`https://app.example.com/api/mobile/monitors/day?ids=${ids}`));
const check = (checkId = id) => getCheck(new Request("https://app.example.com"), { params: Promise.resolve({ id, checkId }) });

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  mockContext.mockReset().mockResolvedValue(context);
  mockAllowed.mockReset().mockReturnValue(true);
  mockDays.mockReset().mockResolvedValue([{ id }]);
  mockCheck.mockReset().mockResolvedValue({ id });
});

it("answers for the caller's own project", async () => {
  const answer = await days(`${id},${id}`);
  expect(await answer.json()).toEqual({ monitors: [{ id }] });
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(mockDays).toHaveBeenCalledWith({ organizationId: "org", projectId: "project" }, [id]);
  expect((await check()).status).toBe(200);
  expect(mockCheck).toHaveBeenCalledWith(context, id, id);
});

it("refuses ids it cannot use before it reads anything", async () => {
  const many = Array.from({ length: 101 }, (_, n) => id.slice(0, -3) + String(n).padStart(3, "0")).join(",");
  for (const ids of ["", "x", `${id},x`, many]) expect((await days(ids)).status).toBe(400);
  expect((await check("x")).status).toBe(404);
  expect(mockDays).not.toHaveBeenCalled();
  expect(mockCheck).not.toHaveBeenCalled();
});

it.each([["days", () => days(id)], ["check", () => check()]] as const)("%s: refuses a caller without access and hides what went wrong", async (_name, call) => {
  mockAllowed.mockReturnValue(false);
  expect((await call()).status).toBe(403);
  expect(mockAllowed).toHaveBeenCalledWith("monitor", "view", context);
  mockContext.mockRejectedValueOnce(new mockAuthError("no"));
  expect((await call()).status).toBe(401);
  mockAllowed.mockReturnValue(true);
  mockDays.mockRejectedValue(new Error("secret"));
  mockCheck.mockRejectedValue(new Error("secret"));
  const failed = await call();
  expect(failed.status).toBe(500);
  expect(await failed.text()).not.toContain("secret");
});

it("says so when the monitor has no such check", async () => {
  mockCheck.mockResolvedValue(null);
  expect((await check()).status).toBe(404);
});
