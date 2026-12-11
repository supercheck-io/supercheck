const values = jest.fn();
const onConflictDoUpdate = jest.fn();
jest.mock("@/utils/db", () => ({ db: { insert: jest.fn(() => ({ values })) } }));

import { saveUserAttribution } from "./attribution-store";

beforeEach(() => {
  jest.clearAllMocks();
  values.mockReturnValue({ onConflictDoUpdate });
  onConflictDoUpdate.mockResolvedValue(undefined);
});

describe("saveUserAttribution", () => {
  it("upserts tags and the answer for the user, keeping the first value", async () => {
    await saveUserAttribution("u1", { attribution: { source: "x", referrerHost: "t.co" }, heardAbout: "github" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", source: "x", referrerHost: "t.co", heardAbout: "github" }));
    const { set } = onConflictDoUpdate.mock.calls[0][0];
    expect(Object.keys(set).sort()).toEqual(["campaign", "content", "heardAbout", "medium", "referrerHost", "source", "term"]);
  });
  it("accepts an answer without tags", async () => {
    await saveUserAttribution("u1", { heardAbout: "reddit" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ heardAbout: "reddit", source: undefined }));
  });
});
