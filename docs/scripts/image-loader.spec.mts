import test from "node:test";
import assert from "node:assert/strict";
import { imageLoader } from "../src/lib/image-loader.ts";

test("screenshots use the 800px copy up to phone 2x widths, keeping the version hash", () => {
  assert.equal(imageLoader({ src: "/screenshots/site/dashboard.webp?v=abc", width: 828 }), "/screenshots/site/dashboard-800w.webp?v=abc");
  assert.equal(imageLoader({ src: "/supercheck-screenshot.webp?v=abc", width: 640 }), "/supercheck-screenshot-800w.webp?v=abc");
});

test("wider screens get the full screenshot", () => {
  assert.equal(imageLoader({ src: "/screenshots/site/dashboard.webp?v=abc", width: 1080 }), "/screenshots/site/dashboard.webp?v=abc");
});

test("other images pass through", () => {
  assert.equal(imageLoader({ src: "/supercheck-logo.png", width: 64 }), "/supercheck-logo.png");
  assert.equal(imageLoader({ src: "/vendor-logos/x.svg", width: 640 }), "/vendor-logos/x.svg");
});
