import { expect, test } from "@playwright/test";

const PAGES = [
  "/tools",
  "/tools/bot",
  "/tools/website-uptime-checker",
  "/tools/api-endpoint-checker",
  "/tools/https-checker",
  "/tools/security-headers-checker",
  "/tools/agent-readiness-checker",
  "/tools/dns-lookup",
  "/tools/social-preview-checker",
  "/tools/domain-expiry-checker",
  "/blog",
  "/blog/monitor-a-login-flow-with-playwright",
  "/compare",
  "/compare/checkly",
  "/alternatives",
  "/alternatives/uptime-kuma",
  "/alternatives/better-stack",
  "/alternatives/datadog-synthetics",
  "/alternatives/uptimerobot",
  "/changelog",
];

for (const path of PAGES) {
  test(`${path}: one h1, canonical without query, no horizontal overflow at 320px in light and dark`, async ({ page }) => {
    await page.route("https://challenges.cloudflare.com/**", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
    await page.setViewportSize({ width: 320, height: 800 });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${path}?url=example.com`);
      await expect(page.locator("h1")).toHaveCount(1);
      const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
      expect(canonical?.endsWith(path)).toBe(true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    }
  });
}

for (const path of ["/", "/pricing", "/product/ai-sre", "/solutions/sre", "/compare/checkly", "/alternatives/uptimerobot", "/support"]) {
  test(`${path}: links and controls are at least 24px tall on mobile`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(path);
    // Open what waits behind a tap, so its links and controls are measured too.
    await page.evaluate(() => document.querySelectorAll("main details").forEach((el) => el.setAttribute("open", "")));
    const small = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("main :is(a, button, input, select, summary), footer a")].flatMap((el) => {
        const { width, height } = el.getBoundingClientRect();
        // WCAG 2.5.8 exempts links inside a sentence.
        const inSentence = getComputedStyle(el).display === "inline" && !!el.closest("p");
        const name = el.getAttribute("aria-label") ?? el.textContent ?? "";
        return width && height && !inSentence && (width < 24 || height < 24) ? [`${name.trim()} ${width}x${height}`] : [];
      }),
    );
    expect(small).toEqual([]);
  });
}

test("/pricing on a phone: the long tables wait behind a tap, and a link to a section opens it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/pricing");
  const limits = page.getByRole("heading", { name: "Usage limits" });
  const rates = page.getByRole("table", { name: "Usage overage rates" });
  const vendors = page.getByRole("list", { name: "Cost and capability comparison by vendor" });
  await expect(limits).toBeHidden();
  await expect(rates).toBeHidden();
  await expect(vendors).toBeHidden();

  await page.getByText("Compare all plan limits").click();
  await expect(limits).toBeVisible();
  await page.getByText("Compare with other tools").click();
  await expect(vendors).toBeVisible();
  // The same link opens the section again after the visitor closed it.
  for (let i = 0; i < 2; i++) {
    await page.getByRole("navigation", { name: "Pricing sections" }).getByRole("link", { name: "Overage rates" }).click();
    await expect(rates).toBeVisible();
    await page.getByText("Show overage rates and caps").click();
    await expect(rates).toBeHidden();
  }

  await page.goto("/changelog");
  await page.goto("/pricing#compare");
  await expect(limits).toBeVisible();
  await expect(page.locator("#compare")).toBeInViewport();
});

for (const javaScriptEnabled of [true, false]) {
  test(`/pricing on a desktop ${javaScriptEnabled ? "with" : "without"} JavaScript: every table is open`, async ({ browser }) => {
    const page = await browser.newPage({ javaScriptEnabled, viewport: { width: 1280, height: 800 } });
    await page.goto("/pricing");
    await expect(page.getByRole("table", { name: "Full plan feature comparison" })).toBeVisible();
    await expect(page.getByRole("table", { name: "Usage overage rates" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Cost and capability comparison by vendor" })).toBeVisible();
    await expect(page.getByText("Compare all plan limits")).toBeHidden();
    await page.close();
  });
}

test("/pricing: the title and description name the product, the prices and the trial", async ({ page }) => {
  await page.goto("/pricing");
  await expect(page).toHaveTitle("Supercheck Cloud pricing: testing, monitoring and AI SRE");
  const description = await page.locator('meta[name="description"]').getAttribute("content");
  const plans = await page.getByText(/^\$\d+\/month$/).allTextContents();
  expect(plans.length).toBe(2);
  for (const text of [...plans.map((plan) => plan.replace("/month", " ")), "30-day free trial"]) expect(description).toContain(text);
});

test("home: canonical and accessible names for the search and video buttons", async ({ page }) => {
  await page.goto("/");
  const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
  expect(canonical && new URL(canonical).pathname).toBe("/");
  await expect(page.getByRole("button", { name: "Search docs" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Watch the overview · 2 min video" })).toBeVisible();
});

test("home: proof and AI SRE come before the rest of the platform, and the incident is labelled as an example", async ({ page }) => {
  await page.goto("/");
  const headings = await page.getByRole("heading", { level: 2 }).allTextContents();
  expect(headings.slice(0, 4)).toEqual([
    "Check it yourself",
    "From alert to likely cause, with the evidence",
    "One place for the work between deploy and incident",
    "Check your site for free",
  ]);
  const example = page.getByRole("figure", { name: "Checkout API: Monitor down" });
  await expect(example.getByText("Example", { exact: true })).toBeVisible();
  await expect(example).toContainText("From our demo project");
  const proof = page.getByRole("region", { name: "Check it yourself" }).getByRole("link");
  await expect(proof).toHaveText(["Read the code", "Changelog", "Security"]);
});

test("home hero: text and buttons sit beside the headline on wide screens and under it on narrow ones", async ({ page }) => {
  await page.goto("/");
  const headline = page.locator("h1");
  const hero = page.locator("main section").filter({ has: headline });
  const start = hero.getByRole("link", { name: "Start free" });
  const github = hero.getByRole("link", { name: "View on GitHub" });

  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const [h, s, g] = await Promise.all([headline.boundingBox(), start.boundingBox(), github.boundingBox()]);
    if (!h || !s || !g) throw new Error("the hero is not visible");
    expect(Math.abs(s.y - g.y), `buttons share a row at ${width}px`).toBeLessThan(1);
    expect(s.height, `button text stays on one line at ${width}px`).toBeLessThan(48);
    if (width >= 1024) expect(s.x, `beside the headline at ${width}px`).toBeGreaterThan(h.x + h.width);
    else expect(s.y, `under the headline at ${width}px`).toBeGreaterThan(h.y + h.height);
  }
});

test("home on a sharp desktop screen: the hero image loads first and the three small screenshots use the small files", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.goto("/");
  await expect(page.getByRole("img", { name: "Supercheck dashboard with monitors" })).toHaveAttribute("fetchpriority", "high");
  for (const name of ["Monitors list with", "Playground editor with", "Public status page with"]) {
    const image = page.getByRole("img", { name });
    await image.scrollIntoViewIfNeeded();
    await expect(image).toHaveJSProperty("complete", true);
    expect(await image.evaluate((el: HTMLImageElement) => el.currentSrc)).toContain("-800w.webp");
  }
  await page.close();
});

test("without an API URL the tool pages show the methodology and a Supercheck link, no form", async ({ page }) => {
  test.skip(process.env.E2E_TOOLS === "configured", "needs the default (unconfigured) build");
  await page.goto("/tools/security-headers-checker");
  await expect(page.getByTestId("tool-unconfigured")).toContainText("This check runs in Supercheck");
  await expect(page.getByTestId("tool-form")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "How we check" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Scoring rules" })).toBeVisible();
});

test("site header: menu links and controls never overlap or leave the page", async ({ page }) => {
  await page.goto("/");
  for (const width of [320, 390, 640, 768, 820, 912, 1023, 1024, 1100, 1279, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const problems = await page.evaluate(() => {
      const controls = [...document.querySelectorAll<HTMLElement>("header a, header button")]
        .filter((element) => element.checkVisibility() && !element.closest("#mobile-nav"))
        .map((element) => ({ name: (element.textContent || element.ariaLabel || "").trim(), box: element.getBoundingClientRect() }))
        .sort((a, b) => a.box.left - b.box.left);
      return controls.flatMap((control, index) => {
        const next = controls[index + 1];
        const limit = next ? next.box.left : document.documentElement.clientWidth;
        return control.box.right > limit + 0.5 ? [`${control.name} runs into ${next?.name ?? "the page edge"}`] : [];
      });
    });
    expect(problems, `at ${width}px`).toEqual([]);
  }
});

test("site header on a tablet: the menu button opens every link, including sign in", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu" }).click();
  const menu = page.getByRole("navigation", { name: "Mobile" });
  await expect(menu.getByRole("link", { name: "Blog", exact: true })).toBeVisible();
  await expect(menu.getByRole("link", { name: "Sign in" })).toBeVisible();
});
