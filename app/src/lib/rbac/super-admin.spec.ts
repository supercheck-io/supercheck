/** @jest-environment node */
const mockRows = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => mockRows() }) }) }) } }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
import { isSuperAdmin } from "./super-admin";

describe("isSuperAdmin", () => {
  const original = process.env.SELF_HOSTED;
  afterEach(() => { process.env.SELF_HOSTED = original; });

  it.each([
    ["Cloud, two-factor on", undefined, { role: "super_admin", twoFactorEnabled: true }, true],
    // A super admin without two-factor acts as a normal user on Cloud.
    ["Cloud, two-factor off", undefined, { role: "super_admin", twoFactorEnabled: false }, false],
    ["Cloud, two-factor unknown", undefined, { role: "super_admin", twoFactorEnabled: null }, false],
    ["self-hosted, two-factor off", "true", { role: "super_admin", twoFactorEnabled: false }, true],
    ["Cloud, normal user with two-factor", undefined, { role: "project_viewer", twoFactorEnabled: true }, false],
  ])("%s", async (_label, selfHosted, row, expected) => {
    if (selfHosted === undefined) delete process.env.SELF_HOSTED; else process.env.SELF_HOSTED = selfHosted;
    mockRows.mockResolvedValue([row]);
    expect(await isSuperAdmin(`u-${_label}`)).toBe(expected);
  });

  it("is false for an unknown user", async () => {
    mockRows.mockResolvedValue([]);
    expect(await isSuperAdmin("missing")).toBe(false);
  });
});
