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
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "u1", role: "project_viewer" }] }) }) }),
  },
}));
jest.mock("@/lib/security/password-reset-cleanup", () => ({ revokeUserApiCredentials: (...a: unknown[]) => revoke(...a) }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
jest.mock("react", () => ({ ...jest.requireActual("react"), cache: (fn: unknown) => fn }));

import { bootstrapFirstSuperAdmin } from "./super-admin";

describe("bootstrapFirstSuperAdmin", () => {
  beforeEach(() => jest.clearAllMocks());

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
