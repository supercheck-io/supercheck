/** @jest-environment node */
jest.mock("@/lib/mobile/device", () => ({ requireMobileDevice: async () => ({ user: { id: "u" }, device: {} }), deviceForApp: () => ({}) }));
jest.mock("@/lib/session", () => ({
  getSelectableOrganizations: async () => [{ id: "o" }],
  getSelectableProjects: async () => ["project_editor", "project_viewer"].map((role) => ({ id: role, role, organizationId: "o" })),
}));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/utils/db", () => ({ db: {} }));
const mockFree = jest.fn(async (_organizationId: string) => false);
jest.mock("@/lib/billing/free-plan", () => ({ isOnFreePlan: (id: string) => mockFree(id) }));

import { GET } from "./route";

const mayInvestigate = async () => {
  const { projects } = (await (await GET()).json()) as { projects: { can: { investigate: boolean } }[] };
  return projects.map((project) => project.can.investigate);
};

afterEach(() => delete process.env.SRE_ENABLED);

it("offers an investigation to who may start one, and to nobody when it is turned off", async () => {
  expect(await mayInvestigate()).toEqual([true, false]);
  process.env.SRE_ENABLED = "false";
  expect(await mayInvestigate()).toEqual([false, false]);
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
