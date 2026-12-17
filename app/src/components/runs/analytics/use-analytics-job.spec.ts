import { renderHook } from "@testing-library/react";
import { resolveAnalyticsJob, useAnalyticsJob, useReconcileAnalyticsJob } from "./use-analytics-job";

let search = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => "/runs",
  useSearchParams: () => new URLSearchParams(search),
}));

describe("useAnalyticsJob", () => {
  it.each([
    ["job=0192F0A1-2B3C-7D4E-8F50-1A2B3C4D5E6F", "0192f0a1-2b3c-7d4e-8f50-1a2b3c4d5e6f"],
    ["job=not-a-uuid", null],
    ["", null],
  ])("reads %j as %j", (query, expected) => {
    search = query;
    expect(renderHook(() => useAnalyticsJob()).result.current.jobParam).toBe(expected);
  });
});

describe("resolveAnalyticsJob", () => {
  const jobs = [{ id: "a" }, { id: "b" }];
  it("keeps a listed job from the URL", () => expect(resolveAnalyticsJob("b", jobs)).toBe("b"));
  it("trusts the URL until the list loads", () => expect(resolveAnalyticsJob("b", [])).toBe("b"));
  it("falls back to the first job when the URL job is not listed (e.g. another job type)", () =>
    expect(resolveAnalyticsJob("zzz", jobs)).toBe("a"));
  it("is null with no URL job and no jobs", () => expect(resolveAnalyticsJob(null, [])).toBeNull());
});

describe("useReconcileAnalyticsJob", () => {
  it("puts the fallback job into the URL once jobs are loaded", () => {
    const setJob = jest.fn();
    renderHook(() => useReconcileAnalyticsJob("a", "zzz", true, setJob));
    expect(setJob).toHaveBeenCalledWith("a");
  });
  it.each([
    ["a", "a", true],
    ["a", null, false],
    [null, null, true],
  ])("leaves the URL alone for %j / %j (loaded %j)", (selected, param, loaded) => {
    const setJob = jest.fn();
    renderHook(() => useReconcileAnalyticsJob(selected, param, loaded, setJob));
    expect(setJob).not.toHaveBeenCalled();
  });
});
