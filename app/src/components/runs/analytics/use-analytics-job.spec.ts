import { resolveAnalyticsJob } from "./use-analytics-job";

describe("resolveAnalyticsJob", () => {
  const jobs = [{ id: "a" }, { id: "b" }];
  it("keeps a listed job from the URL", () => expect(resolveAnalyticsJob("b", jobs)).toBe("b"));
  it("trusts the URL until the list loads", () => expect(resolveAnalyticsJob("b", [])).toBe("b"));
  it("falls back to the first job when the URL job is not listed (e.g. another job type)", () =>
    expect(resolveAnalyticsJob("zzz", jobs)).toBe("a"));
  it("is null with no URL job and no jobs", () => expect(resolveAnalyticsJob(null, [])).toBeNull());
});
