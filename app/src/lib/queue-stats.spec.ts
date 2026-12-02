/** @jest-environment node */
import { getCapacityLimitsForOrg } from "./queue-stats";
import { checkCapacityLimits } from "@/lib/middleware/plan-enforcement";

jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkCapacityLimits: jest.fn() }));

const original = { running: process.env.RUNNING_CAPACITY, queued: process.env.QUEUED_CAPACITY };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
};

beforeEach(() => {
  Reflect.deleteProperty(process.env, "RUNNING_CAPACITY");
  Reflect.deleteProperty(process.env, "QUEUED_CAPACITY");
});
afterAll(() => {
  restore("RUNNING_CAPACITY", original.running);
  restore("QUEUED_CAPACITY", original.queued);
});

describe("getCapacityLimitsForOrg", () => {
  it("uses the one-worker default without an organization", async () => {
    await expect(getCapacityLimitsForOrg()).resolves.toEqual({ runningCapacity: 1, queuedCapacity: 10 });
    expect(checkCapacityLimits).not.toHaveBeenCalled();
  });
  it("uses the environment overrides without an organization", async () => {
    process.env.RUNNING_CAPACITY = "3";
    process.env.QUEUED_CAPACITY = "30";
    await expect(getCapacityLimitsForOrg()).resolves.toEqual({ runningCapacity: 3, queuedCapacity: 30 });
  });
  it("returns the organization's limits", async () => {
    jest.mocked(checkCapacityLimits).mockResolvedValueOnce({ runningCapacity: 5, queuedCapacity: 50 });
    await expect(getCapacityLimitsForOrg("org")).resolves.toEqual({ runningCapacity: 5, queuedCapacity: 50 });
  });
  it("falls back to the default when the limits lookup fails", async () => {
    jest.mocked(checkCapacityLimits).mockRejectedValueOnce(new Error("unavailable"));
    await expect(getCapacityLimitsForOrg("org")).resolves.toEqual({ runningCapacity: 1, queuedCapacity: 10 });
  });
});
