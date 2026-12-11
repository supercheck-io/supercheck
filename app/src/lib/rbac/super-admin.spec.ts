/** @jest-environment node */
const mockRows = jest.fn();
const revoke = jest.fn();
const sessionDelete = jest.fn();
let promotedRows: Array<{ id: string }> = [];
const tx = {
  update: jest.fn(() => ({ set: () => ({ where: () => ({ returning: async () => promotedRows }) }) })),
  delete: jest.fn(() => ({ where: sessionDelete })),
};
jest.mock("@/utils/db", () => ({
  db: {
    transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => mockRows() }) }) }),
  },
}));
jest.mock("@/lib/security/password-reset-cleanup", () => ({ revokeUserApiCredentials: (...a: unknown[]) => revoke(...a) }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
jest.mock("react", () => ({ ...jest.requireActual("react"), cache: (fn: unknown) => fn }));

import { bootstrapFirstSuperAdmin, isSuperAdmin } from "./super-admin";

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

describe("bootstrapFirstSuperAdmin", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.mockResolvedValue([{ id: "u1", role: "project_viewer" }]);
  });

  it("signs the user out and revokes API credentials when it promotes them", async () => {
    promotedRows = [{ id: "u1" }];
    const result = await bootstrapFirstSuperAdmin("a@example.com");
    expect(result.success).toBe(true);
    expect(sessionDelete).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(tx, "u1");
  });

  it("leaves sessions and credentials alone when nothing was promoted", async () => {
    promotedRows = [];
    await bootstrapFirstSuperAdmin("a@example.com");
    expect(sessionDelete).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });
});
