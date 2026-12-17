import { executedTestCount } from "./run-test-count";

describe("executedTestCount", () => {
  it("counts the tests recorded on the run", () => {
    expect(executedTestCount({ a: "passed", b: "failed", c: "skipped" })).toBe(3);
  });
  it("is null when nothing was recorded", () => {
    expect(executedTestCount(undefined)).toBeNull();
    expect(executedTestCount(null)).toBeNull();
    expect(executedTestCount({})).toBeNull();
    expect(executedTestCount(["a"])).toBeNull();
  });
});
