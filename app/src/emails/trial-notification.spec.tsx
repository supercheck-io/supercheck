/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import catalog from "@/lib/billing/plan-catalog.json";
import {
  TrialNotificationEmail,
  trialNotificationSubject,
  type TrialNotificationKind,
} from "./trial-notification";
import { renderTrialNotificationEmail } from "@/lib/email-renderer";

// Real @react-email/render needs a dynamic import Jest cannot run; its text conversion does not.
jest.mock("@react-email/render", () => {
  const { toPlainText } = jest.requireActual("@react-email/render");
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return { plainTextSelectors: [], render: async (el: React.ReactElement, options?: { plainText?: boolean }) => (options?.plainText ? toPlainText(renderToStaticMarkup(el)) : renderToStaticMarkup(el)) };
});

const freeRuns = `you move to the Free plan, which runs up to ${catalog.free.limits.maxMonitors} uptime monitors, checked every ${catalog.free.limits.minCheckIntervalMinutes} minutes, and ${catalog.free.limits.maxStatusPages} status page`;

const base = {
  organizationName: "Acme",
  daysRemaining: 7,
  subscribeUrl: "https://app.supercheck.io/subscribe",
};
const html = (kind: TrialNotificationKind, daysRemaining = 7) =>
  renderToStaticMarkup(
    TrialNotificationEmail({ ...base, kind, daysRemaining, browserMinutes: 1000 }),
  );
const account = (kind: "ending" | "ended", monitorCount: number, statusPageCount: number, isEmpty = false) =>
  renderToStaticMarkup(
    TrialNotificationEmail({ ...base, kind, daysRemaining: 3, monitorCount, statusPageCount, isEmpty }),
  ).replace(/<!-- -->/g, "");

describe("TrialNotificationEmail", () => {
  it("welcomes a new trial with a path to the first monitor and one line on tests", () => {
    const markup = renderToStaticMarkup(
      TrialNotificationEmail({ ...base, kind: "welcome", daysRemaining: 30, ctaUrl: "https://app.supercheck.io/monitors/create" }),
    );
    expect(markup).toContain("Your 30-day trial has started");
    expect(markup).toContain("about 5 minutes");
    expect(markup).toContain("Playwright test");
    expect(markup).toContain('href="https://app.supercheck.io/monitors/create"');
    expect(markup).not.toContain("Manage billing");
  });

  it("sends the day-3 tip to the synthetic monitor docs, not the plan page", () => {
    const markup = renderToStaticMarkup(
      TrialNotificationEmail({ ...base, kind: "day3Tip", ctaUrl: "https://supercheck.io/docs/app/monitor#synthetic-monitor" }),
    );
    expect(markup).toContain("synthetic monitor");
    expect(markup).toContain('href="https://supercheck.io/docs/app/monitor#synthetic-monitor"');
    expect(markup).not.toContain("/subscribe");
  });

  it("falls back to the plan page when no other link is given", () => {
    expect(html("welcome")).toContain('href="https://app.supercheck.io/subscribe"');
  });

  it("says three days before the end that the trial ends in 3 days, and links to subscribe", () => {
    const markup = account("ending", 3, 1);
    expect(markup).toContain("Your free trial ends in 3 days");
    expect(markup).toContain("paused");
    expect(markup).toContain("Nothing is deleted");
    expect(markup).toContain('href="https://app.supercheck.io/subscribe"');
  });

  it("uses the singular for the last day", () => {
    expect(html("ending", 1)).toContain("ends in 1 day<");
  });

  it("tells an ended trial what happened and how to restore it", () => {
    const markup = account("ended", 3, 2);
    expect(markup).toContain("Your free trial has ended");
    expect(markup).toContain("Your 3 monitors are paused and your 2 status pages are archived.");
    expect(markup).toContain("Nothing was deleted");
    expect(markup).toContain("Restore my setup");
  });

  it.each([
    [3, 0, "your 3 monitors will be paused."],
    [1, 0, "your monitor will be paused."],
    [0, 1, "your status page will be archived."],
    [2, 2, "your 2 monitors will be paused and your 2 status pages will be archived."],
  ])("names only what the end will change (%i monitors, %i status pages)", (monitors, pages, sentence) => {
    const markup = account("ending", monitors, pages);
    expect(markup).toContain(`${freeRuns}, and ${sentence}`);
    expect(markup).toContain("Nothing is deleted, and subscribing restores what the end of the trial paused or archived.");
  });

  it.each([
    ["monitors", { monitorCount: 2, statusPageCount: 0, isEmpty: false }],
    ["nothing to pause", { monitorCount: 0, statusPageCount: 0, isEmpty: false }],
    ["nothing set up", { monitorCount: 0, statusPageCount: 0, isEmpty: true }],
  ])("says that paging stops too, in HTML and text, only when on-call is in use (%s)", async (_, account) => {
    const sentence = "on-call paging stops too unless you choose Plus or Pro: new incidents will page nobody.";
    for (const pagingStops of [true, false]) {
      const email = await renderTrialNotificationEmail({ ...base, ...account, kind: "ending", daysRemaining: 3, pagingStops });
      for (const body of [email.html, email.text.replace(/\s+/g, " ")]) expect(body.includes(sentence)).toBe(pagingStops);
    }
  });

  it("does not tell an account with nothing set up that anything will be paused", () => {
    const markup = account("ending", 0, 0, true);
    expect(markup).toContain("You have no monitor set up yet.");
    expect(markup).toContain(`After the trial ${freeRuns}.`);
    expect(markup).not.toMatch(/paused|archived/);
    expect(markup).toContain("Start monitoring");
    expect(markup).not.toContain("Nothing is deleted");
  });

  it("invites an empty ended account to reply and see plans, without claiming anything was paused", () => {
    const markup = account("ended", 0, 0, true);
    expect(markup).toContain(`You are now on the Free plan, which runs up to ${catalog.free.limits.maxMonitors} uptime monitors, checked every ${catalog.free.limits.minCheckIntervalMinutes} minutes, and ${catalog.free.limits.maxStatusPages} status page.`);
    expect(markup).toContain("You can create your first monitor any time.");
    expect(markup).toContain("reply and tell us what you wanted to check");
    expect(markup).toContain("See plans");
    expect(markup).not.toMatch(/paused|archived|Restore/);
  });

  it("claims no pause for an account whose setup was already switched off", () => {
    expect(account("ending", 0, 0)).toContain(`After the trial ${freeRuns}. Test and job runs stop. Choose a plan to keep running them. Nothing is deleted.`);
    expect(account("ending", 0, 0)).not.toContain("You have no monitor set up");
    expect(account("ending", 0, 0)).not.toMatch(/paused|archived/);
    expect(account("ended", 0, 0)).toContain(`You are now on the Free plan, which runs up to ${catalog.free.limits.maxMonitors} uptime monitors, checked every ${catalog.free.limits.minCheckIntervalMinutes} minutes, and ${catalog.free.limits.maxStatusPages} status page. Test and job runs have stopped.`);
    expect(account("ended", 0, 0)).not.toMatch(/are paused|are archived|is paused|is archived/);
    expect(account("ended", 0, 0)).toContain("Nothing was deleted");
  });

  it("tells a 50% browser-minute user what is used and links to subscribe", () => {
    const markup = html("browserHalf");
    expect(markup).toContain("used 50% of your trial browser minutes");
    expect(markup).toContain("1,000 browser minutes");
    expect(markup).toContain('href="https://app.supercheck.io/subscribe"');
  });

  it("tells a 100% browser-minute user that browser checks stopped and links to subscribe", () => {
    const markup = html("browserFull");
    expect(markup).toContain("used 100% of your trial browser minutes");
    expect(markup).toContain("no longer run");
    expect(markup).toContain('href="https://app.supercheck.io/subscribe"');
  });

  it("does not use fear-based or countdown pressure copy", () => {
    for (const kind of ["welcome", "day3Tip", "ending", "ended", "browserHalf", "browserFull"] as const) {
      expect(html(kind).toLowerCase()).not.toMatch(
        /last chance|act now|hurry|don't miss/,
      );
    }
  });

  it.each([
    ["welcome", "[Supercheck] Get your first monitor running in 5 minutes: Acme"],
    ["day3Tip", "[Supercheck] Tip: run a Playwright test as a monitor: Acme"],
    ["ending", "[Supercheck] Your trial ends in 5 days: Acme"],
    ["ended", "[Supercheck] Your trial has ended: Acme"],
    ["browserHalf", "[Supercheck] Half of your trial browser minutes are used: Acme"],
    ["browserFull", "[Supercheck] Your trial browser minutes are used up: Acme"],
  ] as const)("uses a clear %s subject", (kind, subject) => {
    expect(trialNotificationSubject(kind, "Acme", 5, 1000)).toBe(subject);
  });
});
