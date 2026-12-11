import {
  attributionFromQuery,
  attributionNextPath,
  attributionQuery,
  externalReferrerHost,
  sanitizeAttribution,
} from "./attribution";

describe("sanitizeAttribution", () => {
  it("keeps allowlisted, well-formed fields only, lowercased", () => {
    expect(
      sanitizeAttribution({ source: "X", medium: "social", campaign: "Launch", content: "post-1", term: "uptime", referrerHost: "News.YCombinator.com", extra: "no" }),
    ).toEqual({ source: "x", medium: "social", campaign: "launch", content: "post-1", term: "uptime", referrerHost: "news.ycombinator.com" });
  });
  it("drops non-strings, odd characters and empty values", () => {
    expect(sanitizeAttribution({ source: 5, medium: "a b", campaign: "<script>", content: "  ", term: "ok" })).toEqual({ term: "ok" });
    expect(sanitizeAttribution({ referrerHost: "evil.com/path" })).toBeNull();
  });
  it("accepts 100 characters and rejects longer values instead of cutting them", () => {
    expect(sanitizeAttribution({ source: "a".repeat(100) })?.source).toHaveLength(100);
    expect(sanitizeAttribution({ source: `${"a".repeat(100)}/<script>` })).toBeNull();
  });
  it("rejects non-objects", () => {
    for (const bad of [null, undefined, "x", 3, ["a"]]) expect(sanitizeAttribution(bad)).toBeNull();
  });
});

describe("query helpers", () => {
  it("reads utm_* and ref from a query and writes them back", () => {
    const tags = attributionFromQuery(new URLSearchParams("intent=start&utm_source=LinkedIn&utm_medium=social&utm_campaign=launch&utm_content=intro&ref=www.linkedin.com&evil=1"));
    expect(tags).toEqual({ source: "linkedin", medium: "social", campaign: "launch", content: "intro", referrerHost: "www.linkedin.com" });
    expect(attributionQuery(tags!)).toBe("utm_source=linkedin&utm_medium=social&utm_campaign=launch&utm_content=intro&ref=www.linkedin.com");
  });
  it("returns null without valid tags", () => {
    expect(attributionFromQuery(new URLSearchParams("utm_source=%3Cb%3E"))).toBeNull();
  });
});

describe("attributionNextPath", () => {
  it("continues to /setup with the tags and the outside referrer", () => {
    expect(attributionNextPath("?intent=start&utm_source=x&utm_medium=social", "t.co")).toBe("/setup?utm_source=x&utm_medium=social&ref=t.co");
  });
  it("keeps the normal landing page without a utm_source, even with a referrer or other tags", () => {
    expect(attributionNextPath("?utm_medium=social", "t.co")).toBeNull();
    expect(attributionNextPath("?ref=t.co", null)).toBeNull();
  });
  it("keeps the normal landing page without a utm tag", () => {
    expect(attributionNextPath("?intent=start", "google.com")).toBeNull();
    expect(attributionNextPath("", null)).toBeNull();
  });
});

describe("externalReferrerHost", () => {
  it("returns an outside host", () => {
    expect(externalReferrerHost("https://www.linkedin.com/feed", "app.supercheck.io")).toBe("www.linkedin.com");
  });
  it("does not count our own sites as a channel", () => {
    for (const host of ["supercheck.io", "www.supercheck.io", "docs.supercheck.io"]) expect(externalReferrerHost(`https://${host}/`, "app.supercheck.io")).toBeUndefined();
    expect(externalReferrerHost("https://notsupercheck.io/", "app.supercheck.io")).toBe("notsupercheck.io");
  });
  it("keeps ordinary GitHub referrals", () => {
    expect(externalReferrerHost("https://github.com/supercheck-io/supercheck", "app.supercheck.io")).toBe("github.com");
  });
  it("ignores the app's own host and bad referrers", () => {
    expect(externalReferrerHost("https://app.supercheck.io/x", "app.supercheck.io")).toBeUndefined();
    expect(externalReferrerHost("not a url", "app.supercheck.io")).toBeUndefined();
    expect(externalReferrerHost("", "app.supercheck.io")).toBeUndefined();
  });
});
