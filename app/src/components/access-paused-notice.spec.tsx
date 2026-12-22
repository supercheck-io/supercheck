import { render, screen } from "@testing-library/react";
import { AccessPausedNotice } from "./access-paused-notice";
import { AccessPausedProvider, accessPaused } from "./subscription-guard";

let pathname = "/monitors";
jest.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: jest.fn() }),
}));

function renderNotice(value: boolean, { isOwner = true, hasSubscribed = false } = {}) {
  return render(
    <AccessPausedProvider value={value}>
      <AccessPausedNotice isOwner={isOwner} hasSubscribed={hasSubscribed} />
    </AccessPausedProvider>,
  );
}

beforeEach(() => {
  pathname = "/monitors";
});

describe("accessPaused", () => {
  const ended = { active: false, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 0 };
  it.each([
    ["no status", null, false],
    ["a trial that ended", { isActive: false, plan: null, trial: ended }, true],
    ["an active trial", { isActive: false, plan: null, trial: { ...ended, active: true } }, false],
    ["no trial at all", { isActive: false, plan: null, trial: null }, false],
    ["a paying organization", { isActive: true, plan: "plus", trial: ended }, false],
    ["a plan that ended after the trial", { isActive: false, plan: "plus", status: "canceled", trial: ended }, true],
    ["a subscription that needs billing attention", { isActive: false, plan: null, status: "active", trial: ended }, false],
    ["a payment that is overdue", { isActive: false, plan: null, status: "past_due", trial: ended }, false],
  ])("handles %s", (_label, status, expected) => {
    expect(accessPaused(status)).toBe(expected);
  });
});

describe("AccessPausedNotice", () => {
  it("tells an owner what is paused, what is kept and how to continue", () => {
    renderNotice(true);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your trial ended. Checks and alerts are paused. Your monitors are kept. Check details are kept for 7 days, outage records for longer.",
    );
    expect(screen.getByRole("link", { name: "Choose a plan" })).toHaveAttribute("href", "/subscribe");
  });

  it("sends everyone else to an owner, because only owners can subscribe", () => {
    renderNotice(true, { isOwner: false });
    expect(screen.getByRole("status")).toHaveTextContent("Ask an organization owner to choose a plan.");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("does not call an ended subscription a trial", () => {
    renderNotice(true, { hasSubscribed: true });
    expect(screen.getByRole("status")).toHaveTextContent("Your subscription ended.");
    expect(screen.getByRole("status")).not.toHaveTextContent(/trial|7 days/);
  });

  it.each(["/monitors", "/monitors/create", "/status-pages", "/jobs", "/jobs/create", "/jobs/create/k6"])(
    "shows on %s",
    (path) => {
      pathname = path;
      renderNotice(true);
      expect(screen.getByRole("status")).toBeInTheDocument();
    },
  );

  it.each(["/", "/monitors/abc", "/jobs/edit/abc", "/settings"])("stays off %s", (path) => {
    pathname = path;
    expect(renderNotice(true).container).toBeEmptyDOMElement();
  });

  it("shows nothing while the organization has access", () => {
    expect(renderNotice(false).container).toBeEmptyDOMElement();
  });
});
