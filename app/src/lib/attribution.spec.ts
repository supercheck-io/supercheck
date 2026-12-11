import {
  ATTRIBUTION_COOKIE,
  captureAttribution,
  attributionFromPage,
  parseAttributionCookie,
  sanitizeAttribution,
  serializeAttribution,
} from "./attribution";

describe("sanitizeAttribution", () => {
  it("keeps allowlisted, well-formed fields only", () => {
    expect(
      sanitizeAttribution({ source: "x", medium: "social", campaign: "launch", content: "post-1", term: "uptime", referrerHost: "News.YCombinator.com", extra: "no" }),
    ).toEqual({ source: "x", medium: "social", campaign: "launch", content: "post-1", term: "uptime", referrerHost: "news.ycombinator.com" });
  });
  it("drops non-strings, odd characters and empty values", () => {
    expect(sanitizeAttribution({ source: 5, medium: "a b", campaign: "<script>", content: "  ", term: "ok" })).toEqual({ term: "ok" });
    expect(sanitizeAttribution({ referrerHost: "evil.com/path" })).toBeNull();
  });
  it("caps values at 100 characters", () => {
    expect(sanitizeAttribution({ source: "a".repeat(150) })?.source).toHaveLength(100);
  });
  it("rejects non-objects", () => {
    for (const bad of [null, undefined, "x", 3, ["a"]]) expect(sanitizeAttribution(bad)).toBeNull();
  });
});

describe("attributionFromPage", () => {
  it("reads utm params and an external referrer host", () => {
    expect(attributionFromPage("?intent=start&utm_source=linkedin&utm_medium=social&utm_campaign=launch&utm_content=intro", "https://www.linkedin.com/feed", "app.supercheck.io")).toEqual({
      source: "linkedin", medium: "social", campaign: "launch", content: "intro", referrerHost: "www.linkedin.com",
    });
  });
  it("ignores sign-in provider referrers", () => {
    expect(attributionFromPage("", "https://github.com/login/oauth", "app.supercheck.io")).toBeNull();
  });
  it("ignores the app's own host and bad referrers", () => {
    expect(attributionFromPage("", "https://app.supercheck.io/x", "app.supercheck.io")).toBeNull();
    expect(attributionFromPage("", "not a url", "app.supercheck.io")).toBeNull();
  });
});

describe("parseAttributionCookie", () => {
  it("round-trips and finds the cookie among others", () => {
    const value = serializeAttribution({ source: "x", campaign: "launch" });
    expect(parseAttributionCookie(`a=1; ${ATTRIBUTION_COOKIE}=${value}; b=2`)).toEqual({ source: "x", campaign: "launch" });
  });
  it("returns null for missing, malformed, oversized or hostile cookies", () => {
    expect(parseAttributionCookie(null)).toBeNull();
    expect(parseAttributionCookie("a=1")).toBeNull();
    expect(parseAttributionCookie(`${ATTRIBUTION_COOKIE}=%7Bnot-json`)).toBeNull();
    expect(parseAttributionCookie(`${ATTRIBUTION_COOKIE}=${"a".repeat(2000)}`)).toBeNull();
    expect(parseAttributionCookie(`${ATTRIBUTION_COOKIE}=${encodeURIComponent(JSON.stringify({ source: "'; DROP TABLE user;--" }))}`)).toBeNull();
  });
});

describe("captureAttribution", () => {
  const clear = () => { document.cookie = `${ATTRIBUTION_COOKIE}=; Max-Age=0; Path=/`; };
  beforeEach(() => { clear(); window.history.pushState({}, "", "/sign-in?utm_source=x&utm_medium=social"); });
  afterEach(clear);

  it("stores the first touch and never overwrites it", () => {
    captureAttribution();
    expect(parseAttributionCookie(document.cookie)).toEqual({ source: "x", medium: "social" });
    window.history.pushState({}, "", "/sign-in?utm_source=linkedin");
    captureAttribution();
    expect(parseAttributionCookie(document.cookie)?.source).toBe("x");
  });
  it("writes nothing when there are no tags", () => {
    window.history.pushState({}, "", "/sign-in");
    captureAttribution();
    expect(document.cookie).not.toContain(ATTRIBUTION_COOKIE);
  });
});
