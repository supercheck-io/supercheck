import { render, screen } from "@testing-library/react";
import { AccessPausedNotice } from "./access-paused-notice";
import { AccessPausedProvider, accessPaused, type AccessPaused } from "./subscription-guard";

let pathname = "/monitors";
jest.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: jest.fn() }),
}));

function renderNotice(value: AccessPaused, isOwner = true) {
  return render(
    <AccessPausedProvider value={value}>
      <AccessPausedNotice isOwner={isOwner} />
    </AccessPausedProvider>,
  );
}

beforeEach(() => {
  pathname = "/monitors";
});

describe("accessPaused", () => {
  const ended = { active: false, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 0 };
  it.each([
    ["no status", null, null],
    ["a trial that ended", { isActive: false, plan: null, hasSubscribed: false, trial: ended }, "trial"],
    ["an active trial", { isActive: false, plan: null, trial: { ...ended, active: true } }, null],
    ["no trial at all", { isActive: false, plan: null, trial: null }, null],
    ["a paying organization", { isActive: true, plan: "plus", trial: ended }, null],
    ["a plan that ended after the trial", { isActive: false, plan: "plus", status: "canceled", subscriptionEndsAt: "2026-11-20T00:00:00.000Z", hasSubscribed: true, trial: ended }, "subscription"],
    ["a revoked subscription, whose plan was cleared", { isActive: false, plan: null, status: "none", hasSubscribed: true, trial: ended }, "subscription"],
    ["a subscription that needs billing attention", { isActive: false, plan: null, status: "active", trial: ended }, "billing"],
    ["a payment that is overdue", { isActive: false, plan: null, status: "past_due", trial: ended }, "billing"],
    ["a canceled plan that is still running", { isActive: false, plan: null, status: "canceled", subscriptionEndsAt: "2999-01-01T00:00:00.000Z", trial: ended }, "billing"],
  ])("handles %s", (_label, status, expected) => {
    expect(accessPaused(status)).toBe(expected);
  });
});

describe("AccessPausedNotice", () => {
  it("tells an owner what is paused, what is kept and how to continue", () => {
    renderNotice("trial");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your trial ended. Checks and alerts are paused. Your monitors are kept. Check details are kept for 7 days, outage records for longer.",
    );
    expect(screen.getByRole("link", { name: "Choose a plan" })).toHaveAttribute("href", "/subscribe");
  });

  it("shows on the first setup form", () => {
    pathname = "/setup";
    renderNotice("trial");
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("sends everyone else to an owner, because only owners can subscribe", () => {
    renderNotice("trial", false);
    expect(screen.getByRole("status")).toHaveTextContent("Ask an organization owner to choose a plan.");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("does not call an ended subscription a trial", () => {
    renderNotice("subscription");
    expect(screen.getByRole("status")).toHaveTextContent("Your subscription ended.");
    expect(screen.getByRole("status")).not.toHaveTextContent(/trial|7 days/);
  });

  it.each([
    [true, "Review billing"],
    [false, "Ask an organization owner to review billing."],
  ])("explains a subscription that could not be confirmed (owner: %s)", (isOwner, action) => {
    renderNotice("billing", isOwner);
    expect(screen.getByRole("status")).toHaveTextContent(
      `We could not confirm your subscription. Creating and running are off until your billing setup is fixed.${action}`,
    );
    expect(screen.queryAllByRole("link", { name: "Review billing" })).toHaveLength(isOwner ? 1 : 0);
  });

  it.each(["/monitors", "/monitors/create", "/status-pages", "/jobs", "/jobs/create", "/jobs/create/k6"])(
    "shows on %s",
    (path) => {
      pathname = path;
      renderNotice("trial");
      expect(screen.getByRole("status")).toBeInTheDocument();
    },
  );

  it.each(["/", "/monitors/abc", "/jobs/edit/abc", "/settings"])("stays off %s", (path) => {
    pathname = path;
    expect(renderNotice("trial").container).toBeEmptyDOMElement();
  });

  it("shows nothing while the organization has access", () => {
    expect(renderNotice(null).container).toBeEmptyDOMElement();
  });
});
