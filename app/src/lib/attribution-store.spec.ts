const values = jest.fn();
const onConflictDoNothing = jest.fn();
const onConflictDoUpdate = jest.fn();
jest.mock("@/utils/db", () => ({ db: { insert: jest.fn(() => ({ values })) } }));

import { recordSignupAttribution, saveHeardAbout } from "./attribution-store";
import { serializeAttribution } from "./attribution";

beforeEach(() => {
  jest.clearAllMocks();
  values.mockReturnValue({ onConflictDoNothing, onConflictDoUpdate });
  onConflictDoNothing.mockResolvedValue(undefined);
  onConflictDoUpdate.mockResolvedValue(undefined);
});

describe("recordSignupAttribution", () => {
  it("stores the validated cookie for the new user", async () => {
    await recordSignupAttribution("u1", `sc_attr=${serializeAttribution({ source: "x", medium: "social" })}`);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", source: "x", medium: "social" }));
  });
  it("does nothing without a valid cookie", async () => {
    await recordSignupAttribution("u1", "sc_attr=garbage");
    await recordSignupAttribution("u1", null);
    expect(values).not.toHaveBeenCalled();
  });
  it("never throws when the insert fails", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    onConflictDoNothing.mockRejectedValueOnce(new Error("db down"));
    await expect(recordSignupAttribution("u1", `sc_attr=${serializeAttribution({ source: "x" })}`)).resolves.toBeUndefined();
  });
});

describe("saveHeardAbout", () => {
  it("upserts the answer for the user", async () => {
    await saveHeardAbout("u1", "github");
    expect(values).toHaveBeenCalledWith({ userId: "u1", heardAbout: "github" });
    expect(onConflictDoUpdate).toHaveBeenCalled();
  });
});
