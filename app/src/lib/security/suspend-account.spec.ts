/** @jest-environment node */
const tx = { update: jest.fn(), delete: jest.fn() };
const set = jest.fn();
const returning = jest.fn().mockResolvedValue([{ id: "user-1" }]);
const where = jest.fn().mockReturnValue({ returning });
jest.mock("@/utils/db", () => ({ db: { transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } }));
jest.mock("drizzle-orm", () => ({ ...jest.requireActual("drizzle-orm"), eq: (column: unknown, value: unknown) => ({ column, value }) }));

jest.mock("./user-sessions", () => ({ sessionsHeldBy: (userId: string) => ({ sessionsHeldBy: userId }) }));

import { oauthAccessToken, oauthRefreshToken, session, user } from "@/db/schema";
import { suspendAccount } from "./suspend-account";

describe("suspendAccount", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    set.mockReturnValue({ where });
    tx.update.mockReturnValue({ set });
    tx.delete.mockReturnValue({ where });
  });

  it("bans the user, expires every session and deletes OAuth tokens in one transaction", async () => {
    const until = new Date("2026-11-01T00:00:00Z");
    await expect(suspendAccount("user-1", "abuse", until)).resolves.toBe(true);
    expect(tx.update).toHaveBeenCalledWith(user);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ banned: true, banReason: "abuse", banExpires: until }));
    expect(tx.update).toHaveBeenCalledWith(session);
    expect(set).toHaveBeenCalledWith({ expiresAt: new Date(0) });
    expect(tx.delete).toHaveBeenCalledWith(oauthAccessToken);
    expect(tx.delete).toHaveBeenCalledWith(oauthRefreshToken);
    expect(where).toHaveBeenCalledWith({ sessionsHeldBy: "user-1" });
    expect(where).toHaveBeenCalledWith({ column: oauthRefreshToken.userId, value: "user-1" });
  });

  it("returns false and touches no sessions or tokens when the user does not exist", async () => {
    returning.mockResolvedValueOnce([]);
    await expect(suspendAccount("missing", "abuse", null)).resolves.toBe(false);
    expect(tx.update).not.toHaveBeenCalledWith(session);
    expect(tx.delete).not.toHaveBeenCalled();
  });
});
