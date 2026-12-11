/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import {
  TrialNotificationEmail,
  trialNotificationSubject,
  type TrialNotificationKind,
} from "./trial-notification";

const base = {
  organizationName: "Acme",
  daysRemaining: 7,
  subscribeUrl: "https://app.supercheck.io/subscribe",
};
const html = (kind: TrialNotificationKind, daysRemaining = 7) =>
  renderToStaticMarkup(
    TrialNotificationEmail({ ...base, kind, daysRemaining, browserMinutes: 1000 }),
  );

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
    const markup = html("ending", 3);
    expect(markup).toContain("Your free trial ends in 3 days");
    expect(markup).toContain("paused");
    expect(markup).toContain("Nothing is deleted");
    expect(markup).toContain('href="https://app.supercheck.io/subscribe"');
  });

  it("uses the singular for the last day", () => {
    expect(html("ending", 1)).toContain("ends in 1 day<");
  });

  it("tells an ended trial what happened and how to restore it", () => {
    const markup = html("ended", 0);
    expect(markup).toContain("Your free trial has ended");
    expect(markup).toContain(
      "monitors are paused and your status pages are archived",
    );
    expect(markup).toContain("Nothing was deleted");
    expect(markup).toContain("Restore my setup");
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
