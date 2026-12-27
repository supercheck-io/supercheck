/** @jest-environment node */
jest.mock("@/lib/mobile/device", () => ({ requireMobileDevice: async () => ({ user: { id: "u" }, device: {} }), deviceForApp: () => ({}) }));
jest.mock("@/lib/session", () => ({
  getSelectableOrganizations: async () => [{ id: "o" }],
  getSelectableProjects: async () => ["project_editor", "project_viewer"].map((role) => ({ id: role, role, organizationId: "o" })),
}));
const mockLapsed = jest.fn(async (): Promise<unknown> => null);
jest.mock("@/lib/sre/lapsed-org-gate", () => ({ lapsedWriteBlock: () => mockLapsed() }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/utils/db", () => ({ db: {} }));
const mockFree = jest.fn(async (_organizationId: string) => false);
jest.mock("@/lib/billing/free-plan", () => ({ isOnFreePlan: (id: string) => mockFree(id) }));

import { GET } from "./route";

type Action = "investigate" | "createIncidents" | "updateIncidents";
const may = async (action: Action) => {
  const { projects } = (await (await GET()).json()) as { projects: { can: Record<Action, boolean> }[] };
  return projects.map((project) => project.can[action]);
};
const mayInvestigate = () => may("investigate");

afterEach(() => delete process.env.SRE_ENABLED);

it("offers an investigation to who may start one, and to nobody when it is turned off", async () => {
  expect(await mayInvestigate()).toEqual([true, false]);
  process.env.SRE_ENABLED = "false";
  expect(await mayInvestigate()).toEqual([false, false]);
});

it("asks once per organization if reporting is allowed, and an outage of that check hides nothing", async () => {
  mockLapsed.mockClear();
  expect(await may("createIncidents")).toEqual([true, false]);
  expect(mockLapsed).toHaveBeenCalledTimes(1);
  mockLapsed.mockRejectedValueOnce(new Error("billing is down"));
  expect(await may("createIncidents")).toEqual([true, false]);
  mockLapsed.mockResolvedValue({ ok: false, code: "subscription_required", error: "" });
  expect(await may("createIncidents")).toEqual([false, false]);
  // Handling one that is open stays possible.
  expect(await may("updateIncidents")).toEqual([true, false]);
});

it("offers no check on request to a Free organization, and leaves pausing", async () => {
  const offered = async () => {
    const { projects } = (await (await GET()).json()) as { projects: { can: { checkMonitors: boolean; updateMonitors: boolean } }[] };
    return projects.map(({ can }) => [can.checkMonitors, can.updateMonitors]);
  };
  expect(await offered()).toEqual([[true, true], [false, false]]);
  mockFree.mockResolvedValue(true);
  expect(await offered()).toEqual([[false, true], [false, false]]);
  expect(mockFree).toHaveBeenCalledWith("o");
});
