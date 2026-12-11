const values = jest.fn();
const onConflictDoUpdate = jest.fn();
const limit = jest.fn();
jest.mock("@/utils/db", () => ({
  db: {
    insert: jest.fn(() => ({ values })),
    select: jest.fn(() => ({ from: () => ({ where: () => ({ limit }) }) })),
  },
}));

import { saveUserAttribution } from "./attribution-store";

const DAY = 86_400_000;
beforeEach(() => {
  jest.clearAllMocks();
  values.mockReturnValue({ onConflictDoUpdate });
  onConflictDoUpdate.mockResolvedValue(undefined);
  limit.mockResolvedValue([{ createdAt: new Date() }]);
});

describe("saveUserAttribution", () => {
  it("upserts tags and the answer for a new account, keeping the first value", async () => {
    await saveUserAttribution("u1", { attribution: { source: "x", referrerHost: "t.co" }, heardAbout: "github" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", source: "x", referrerHost: "t.co", heardAbout: "github" }));
    const { set } = onConflictDoUpdate.mock.calls[0][0];
    expect(Object.keys(set).sort()).toEqual(["campaign", "content", "heardAbout", "medium", "referrerHost", "source", "term"]);
  });
  it("writes only the answer when none is given with tags", async () => {
    await saveUserAttribution("u1", { heardAbout: "reddit" });
    expect(JSON.parse(JSON.stringify(values.mock.calls[0][0]))).toEqual({ userId: "u1", heardAbout: expect.any(String) });
  });
  it("ignores tags without a source, and tags for an older account", async () => {
    await saveUserAttribution("u1", { attribution: { referrerHost: "t.co" } });
    expect(values).not.toHaveBeenCalled();
    limit.mockResolvedValue([{ createdAt: new Date(Date.now() - 8 * DAY) }]);
    await saveUserAttribution("u1", { attribution: { source: "x" } });
    expect(values).not.toHaveBeenCalled();
    await saveUserAttribution("u1", { attribution: { source: "x" }, heardAbout: "github" });
    expect(JSON.parse(JSON.stringify(values.mock.calls[0][0]))).toEqual({ userId: "u1", heardAbout: expect.any(String) });
  });
});
