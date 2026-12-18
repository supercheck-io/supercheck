import { currentPageFrom, getBackTarget, runHref, sanitizeFrom } from "./run-navigation";

describe("sanitizeFrom", () => {
  it.each(["/jobs/abc", "/jobs/abc?tab=runs", "/monitors/1#x"])("accepts %s", (v) => {
    expect(sanitizeFrom(v)).toBe(v);
  });

  it.each([
    "//evil.com",
    "/.//evil.com",
    "/..//evil.com",
    "/jobs/../..//evil.com",
    "///evil.com",
    "/\\evil.com",
    "\\\\evil.com",
    "/\t/evil.com",
    "/\n/evil.com",
    "http://evil.com",
    "https://evil.com/jobs",
    "javascript:alert(1)",
    "evil.com",
    "jobs/1",
    "",
    "/" + "a".repeat(600),
  ])("rejects %j", (v) => {
    expect(sanitizeFrom(v)).toBeNull();
  });

  it("rejects non-strings and takes the first of repeated params", () => {
    expect(sanitizeFrom(undefined)).toBeNull();
    expect(sanitizeFrom(42)).toBeNull();
    expect(sanitizeFrom(["/jobs/1", "//evil.com"])).toBe("/jobs/1");
    expect(sanitizeFrom(["//evil.com", "/jobs/1"])).toBeNull();
  });
});

describe("getBackTarget", () => {
  it("defaults to the runs list", () => {
    expect(getBackTarget(undefined)).toMatchObject({ href: "/runs", label: "Back to runs", crumbHref: "/runs" });
    expect(getBackTarget("//evil.com")).toMatchObject({ href: "/runs", label: "Back to runs" });
  });

  it.each([
    ["/jobs/1", "Back to job", "/jobs"],
    ["/monitors/2?tab=results", "Back to monitor", "/monitors"],
    ["/playground/3", "Back to test", "/playground"],
    ["/tests/3", "Back to test", "/tests"],
    ["/incidents/4", "Back to incident", "/incidents"],
  ])("labels %s by origin", (from, label, crumbHref) => {
    expect(getBackTarget(from)).toMatchObject({ href: from, label, crumbHref });
  });

  it("uses the plural label for a list page", () => {
    expect(getBackTarget("/jobs")).toMatchObject({ href: "/jobs", label: "Back to jobs" });
    expect(getBackTarget("/jobs?job=j1")).toMatchObject({ label: "Back to jobs" });
  });

  it("keeps filters when returning to the runs list", () => {
    expect(getBackTarget("/runs?view=k6")).toMatchObject({ href: "/runs?view=k6", label: "Back to runs" });
  });

  it("ignores a from that points at a run page", () => {
    expect(getBackTarget("/runs/abc")).toMatchObject({ href: "/runs", label: "Back to runs" });
  });

  it("uses a neutral label for other internal pages", () => {
    expect(getBackTarget("/somewhere")).toMatchObject({ href: "/somewhere", label: "Back" });
  });
});

describe("runHref", () => {
  it("adds an encoded from only when safe", () => {
    expect(runHref("r1")).toBe("/runs/r1");
    expect(runHref("r1", "/jobs/j1")).toBe("/runs/r1?from=%2Fjobs%2Fj1");
    expect(runHref("r1", "//evil.com")).toBe("/runs/r1");
    expect(runHref("r1", "/runs/r2")).toBe("/runs/r1");
  });
});

describe("currentPageFrom", () => {
  it("is null on the runs pages and the page path elsewhere", () => {
    window.history.pushState({}, "", "/runs");
    expect(currentPageFrom()).toBeNull();
    window.history.pushState({}, "", "/jobs/j1?x=1");
    expect(currentPageFrom()).toBe("/jobs/j1?x=1");
  });
});
