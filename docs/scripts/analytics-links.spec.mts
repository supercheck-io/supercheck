import test from "node:test";
import assert from "node:assert/strict";
import { appLinkTarget, landingTags, withLandingTags } from "../src/lib/analytics-links.ts";
// The app reads the tags back with its own parser, so a change on either side fails here.
import { attributionFromQuery } from "../../app/src/lib/attribution.ts";

const APP = "https://app.supercheck.io";

test("landingTags needs a utm_source and adds the outside referrer", () => {
  assert.equal(landingTags("?ref=x", "https://news.ycombinator.com/", "supercheck.io"), null);
  assert.deepEqual(landingTags("?utm_source=LinkedIn&utm_campaign=launch", "https://www.linkedin.com/feed/", "supercheck.io"), {
    source: "linkedin",
    campaign: "launch",
    referrerHost: "www.linkedin.com",
  });
  // Our own site is not a referrer.
  assert.deepEqual(landingTags("?utm_source=x", "https://supercheck.io/pricing", "supercheck.io"), { source: "x" });
});

test("withLandingTags tags app sign-in and sign-up links only, once", () => {
  const tags = { source: "linkedin", campaign: "launch", referrerHost: "www.linkedin.com" };
  const tagged = withLandingTags(`${APP}/sign-in?intent=start`, tags, APP);
  const url = new URL(tagged);
  assert.equal(url.searchParams.get("intent"), "start");
  assert.deepEqual(attributionFromQuery(url.searchParams), tags);
  assert.equal(withLandingTags(`${APP}/sign-in?utm_source=x`, tags, APP), `${APP}/sign-in?utm_source=x`);
  assert.equal(withLandingTags(`${APP}/monitors/create?type=website`, tags, APP), `${APP}/monitors/create?type=website`);
  assert.equal(withLandingTags("https://github.com/supercheck-io/supercheck", tags, APP), "https://github.com/supercheck-io/supercheck");
  assert.equal(withLandingTags(`${APP}/sign-in`, null, APP), `${APP}/sign-in`);
});

test("appLinkTarget names the app page and ignores other sites", () => {
  assert.equal(appLinkTarget(`${APP}/sign-in?intent=start`, APP), "sign-in");
  assert.equal(appLinkTarget(`${APP}/monitors/create?type=website`, APP), "monitors");
  assert.equal(appLinkTarget(`${APP}/`, APP), "home");
  assert.equal(appLinkTarget("https://supercheck.io/pricing", APP), null);
  assert.equal(appLinkTarget("not a url", APP), null);
});
