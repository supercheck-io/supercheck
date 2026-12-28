/** @jest-environment node */
import { NextResponse } from "next/server";

const mockDevice = jest.fn();
const mockProjects = jest.fn();
const mockFind = jest.fn();
jest.mock("@/lib/mobile/device", () => ({ requireMobileDevice: () => mockDevice() }));
jest.mock("@/lib/session", () => ({ getSelectableProjects: () => mockProjects() }));
jest.mock("@/lib/mobile/open", () => ({ LINK_KINDS: { incident: "sre_incident", run: "job", monitor: "monitor" }, projectOfLink: (...args: unknown[]) => mockFind(...args) }));
const mockAllowed = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...args: unknown[]) => mockAllowed(...args) }));

import { GET } from "./route";

const ID = "11111111-1111-4111-8111-111111111111";
const open = (search: string) => GET(new Request(`https://x/api/mobile/open?${search}`));

beforeEach(() => {
  jest.clearAllMocks();
  mockDevice.mockResolvedValue({ user: { id: "u" } });
  mockProjects.mockResolvedValue([{ id: "p1", organizationId: "o", role: "project_viewer" }, { id: "p2", organizationId: "o", role: "none" }]);
  mockAllowed.mockImplementation((_resource, _action, context) => context.project.userRole === "project_viewer");
});

it("looks only in projects where this person may view that kind", async () => {
  mockFind.mockResolvedValue("p1");
  const response = await open(`kind=run&id=${ID}`);
  expect(await response.json()).toEqual({ projectId: "p1" });
  expect(mockAllowed).toHaveBeenCalledWith("job", "view", expect.anything());
  expect(mockFind).toHaveBeenCalledWith(["p1"], "run", ID);
});

it.each([`kind=organization&id=${ID}`, "kind=run&id=1", ""])("answers not found without a lookup for %p", async (search) => {
  expect((await open(search)).status).toBe(404);
  expect(mockFind).not.toHaveBeenCalled();
});

it("gives gone and not allowed the same answer, and needs a phone", async () => {
  mockFind.mockResolvedValue(null);
  expect((await open(`kind=incident&id=${ID}`)).status).toBe(404);
  mockDevice.mockResolvedValue(NextResponse.json({}, { status: 401 }));
  expect((await open(`kind=incident&id=${ID}`)).status).toBe(401);
});
