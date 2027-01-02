import { useOrganizations } from "@/hooks/use-organizations";
import { useQuery } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SubscriptionTab } from "./subscription-tab";
import SubscribePage from "../../app/(onboarding)/subscribe/page";


jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock("@/components/billing/spending-limits", () => ({
  SpendingLimits: ({ onSaved }: { onSaved: () => Promise<void> }) => (
    <button onClick={onSaved}>Refresh after save</button>
  ),
}));

const mockUseOrganizations = jest.fn(() => ({
  activeOrganization: { id: "org_1", name: "Test organization", role: "org_owner", subscriptionStatus: "none" },
  isPending: false, isError: false,
}));
jest.mock("@/hooks/use-organizations", () => ({ useOrganizations: () => mockUseOrganizations() }));

// Radix popovers measure their trigger; jsdom has no ResizeObserver.
Object.defineProperty(global, "ResizeObserver", {
  value: class { observe() {} unobserve() {} disconnect() {} },
  writable: true,
  configurable: true,
});

const meter = { used: 0, included: 100, overage: 0, percentage: 0 };
const resource = { current: 1, limit: 5, remaining: 4, percentage: 20 };
const subscription = {
  plan: "plus", status: "active", basePriceCents: 2900,
  currentPeriodStart: null, currentPeriodEnd: null, hasBillingCustomer: true,
};
const billing = {
  organizationId: "org_1",
  subscription,
  usage: { playwrightMinutes: { ...meter, used: 0.0833 }, k6VuMinutes: meter, aiCredits: meter, sreInvestigations: meter },
  limits: { monitors: resource, statusPages: resource, projects: resource, teamMembers: resource },
  planFeatures: { dataRetentionDays: 7, aggregatedDataRetentionDays: 30 },
};
const pricing = { plans: [{
  id: "pro", name: "Pro", price: 99,
  features: { playwrightMinutes: 10000, k6VuMinutes: 75000, sreInvestigationUnits: 100 },
  overagePricing: { playwrightMinutes: 0.02, k6VuMinutes: 0.0025, sreInvestigationUnits: 0.5 },
}] };

const mockInvalidateQueries = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: jest.fn(),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

function subscriptionAccessFixture() {
  const org = (useOrganizations as jest.Mock)().activeOrganization;
  const isActive = org?.subscriptionStatus === "active" || org?.subscriptionStatus === "past_due" ||
    (org?.subscriptionStatus === "canceled" && new Date(org.subscriptionEndsAt).getTime() > Date.now());
  return {
    data: org ? { organizationId: org.id, isActive: Boolean(isActive), plan: isActive ? "plus" : null,
      status: org.subscriptionStatus ?? "none", subscriptionEndsAt: org.subscriptionEndsAt,
      reason: isActive ? "active" : org.subscriptionStatus === "canceled" ? "canceled_expired" : "inactive" } : undefined,
    isPending: !org, isError: false, refetch: jest.fn(),
  };
}

describe("SubscriptionTab", () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();
  beforeEach(() => {
    (useQuery as jest.Mock).mockReset().mockImplementation(subscriptionAccessFixture);
    mockUseOrganizations.mockReturnValue({ activeOrganization: { id: "org_1", name: "Test organization", role: "org_owner", subscriptionStatus: "none" }, isPending: false, isError: false });
    fetchMock.mockReset().mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url.endsWith("/current") ? billing
        : url.endsWith("/pricing") ? pricing : { organizationId: "org_1", spending: { currentDollars: 1.25 } },
    }));
    global.fetch = fetchMock;
  });
  afterEach(() => { global.fetch = originalFetch; });

  it("shows fractional minutes, real period availability, and an owner portal action", async () => {
    render(<SubscriptionTab currentUserRole="org_owner" />);
    expect(await screen.findByText("$30.25")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Plan details" }));
    expect(await screen.findByText("Billing period unavailable")).toBeInTheDocument();
    expect(screen.getByText(/Check details kept/)).toBeInTheDocument();
    expect(screen.getByText(/Hourly charts kept/)).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // The estimate caption and the Plus upgrade hint are shown inline, not behind info buttons.
    expect(screen.getByText(/before tax/)).toBeInTheDocument();
    expect(screen.getByText(/Need more than \d+ members\? Pro includes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manage subscription" })).toBeEnabled();
    expect(screen.getByRole("progressbar", { name: "Playwright minutes" }))
      .toHaveAttribute("aria-valuetext", "0.0833 used of 100 included");
    expect(screen.getByText("0.0833 / 100")).toBeInTheDocument();
  });

  it("adds paid Pro member seats to the estimate and its breakdown", async () => {
    const pro = {
      ...billing,
      subscription: { ...subscription, plan: "pro", basePriceCents: 9900 },
      limits: { ...billing.limits, teamMembers: { current: 27, limit: 30, remaining: 3, percentage: 90, included: 25, purchasedSeats: 30, extraMemberPriceCents: 800 } },
    };
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url.endsWith("/current") ? pro
        : url.endsWith("/pricing") ? pricing : { organizationId: "org_1", spending: { currentDollars: 1.25 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    // $99 plan + 5 extra members at $8 + $1.25 overage.
    expect(await screen.findByText("$140.25")).toBeInTheDocument();
    expect(screen.getByText(/\$99\.00 plan \+ \$40\.00 extra members/)).toBeInTheDocument();
  });

  it.each([true, false])("keeps the portal for an existing customer without a plan (active trial: %s)", async (active) => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/current")
        ? { ...billing, subscription: { ...subscription, plan: null, status: "none", basePriceCents: null },
            trial: { active, daysRemaining: active ? 9 : 0, expiresAt: "2026-11-01T00:00:00.000Z" } }
        : { organizationId: "org_1", spending: { currentDollars: 0 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    expect(await screen.findByRole("link", { name: "Choose a plan" })).toHaveAttribute("href", "/subscribe");
    expect(screen.getByRole("button", { name: "Manage subscription" })).toBeEnabled();
  });
  it("does not offer the portal without a billing customer", async () => {
    fetchMock.mockImplementation(async (url: string) => ({ ok: true, json: async () => url.endsWith("/current")
      ? { ...billing, subscription: { ...subscription, plan: null, hasBillingCustomer: false } }
      : { organizationId: "org_1", spending: { currentDollars: 0 } } }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByRole("link", { name: "Choose a plan" });
    expect(screen.queryByRole("button", { name: "Manage subscription" })).not.toBeInTheDocument();
  });
  it.each(["past_due", "canceled"])("keeps the portal for an existing %s plan", async (status) => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/current")
        ? { ...billing, subscription: { ...subscription, status, currentPeriodEnd: "2099-11-01T00:00:00.000Z" } }
        : { organizationId: "org_1", spending: { currentDollars: 0 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    expect(await screen.findByRole("button", { name: "Manage subscription" })).toBeEnabled();
  });
  it("does not offer the owner portal action to an admin", async () => {
    render(<SubscriptionTab currentUserRole="org_admin" />);
    await screen.findByText("Plus plan");
    expect(screen.queryByRole("button", { name: "Manage subscription" })).not.toBeInTheDocument();
  });

  it("does not combine a subscription with another organization's spending", async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/current") ? billing
        : url.endsWith("/pricing") ? pricing : {
          organizationId: "org_2", spending: { currentDollars: 300, hardStopEnabled: true, isAtLimit: true },
        },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    expect(await screen.findByText("Usage estimate unavailable")).toBeInTheDocument();
    expect(screen.queryByText("$329.00")).not.toBeInTheDocument();
    expect(screen.queryByText(/Paused at cap/)).not.toBeInTheDocument();
  });

  it("clears a stale estimate when usage cannot be refreshed", async () => {
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByText("$30.25");
    fetchMock.mockImplementation(async (url: string) => ({
      ok: url.endsWith("/current"), json: async () => billing,
    }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh after save" }));
    expect(await screen.findByText("Usage estimate unavailable")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));
    expect(screen.queryByText("$30.25")).not.toBeInTheDocument();
  });

  it("retains the estimate while refreshing and clears it if subscription refresh fails", async () => {
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByText("$30.25");
    let resolveCurrent!: (response: { ok: boolean; json: () => Promise<object> }) => void;
    const pendingCurrent = new Promise((resolve) => { resolveCurrent = resolve; });
    fetchMock.mockImplementation(async (url: string) => url.endsWith("/current")
      ? pendingCurrent
      : { ok: true, json: async () => ({ organizationId: "org_1", spending: { currentDollars: 5 } }) });
    fireEvent.click(screen.getByRole("button", { name: "Refresh after save" }));
    expect(screen.getByText("$30.25")).toBeInTheDocument();
    expect(screen.queryByText("Usage estimate unavailable")).not.toBeInTheDocument();
    await act(async () => { resolveCurrent({ ok: false, json: async () => ({ error: "Unavailable" }) }); });
    expect(await screen.findByText("Unable to load subscription data")).toBeInTheDocument();
    expect(screen.queryByText("Plus plan")).not.toBeInTheDocument();
    expect(screen.queryByText("$34.00")).not.toBeInTheDocument();
  });

  it("ignores an older refresh failure after a newer refresh succeeds", async () => {
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByText("$30.25");
    let failEarlier!: (error: Error) => void;
    const earlier = new Promise((_, reject) => { failEarlier = reject; });
    fetchMock.mockImplementation(async (url: string) => url.endsWith("/current")
      ? earlier : { ok: true, json: async () => ({ organizationId: "org_1", spending: { currentDollars: 5 } }) });
    fireEvent.click(screen.getByRole("button", { name: "Refresh after save" }));
    fetchMock.mockImplementation(async (url: string) => ({ ok: true,
      json: async () => url.endsWith("/current") ? billing : { organizationId: "org_1", spending: { currentDollars: 2 } },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh after save" }));
    await screen.findByText("$31.00");
    await act(async () => { failEarlier(new Error("Older request failed")); });
    expect(screen.getByText("$31.00")).toBeInTheDocument();
    expect(screen.queryByText("Usage estimate unavailable")).not.toBeInTheDocument();
  });

  it("offers recovery without a paid-plan estimate after an expired cancellation", async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url.endsWith("/current")
        ? { ...billing, subscription: { ...subscription, plan: null, status: "canceled", basePriceCents: null } }
        : { organizationId: "org_1", spending: { currentDollars: 0 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByText("No active plan");
    expect(screen.getByRole("link", { name: "Resubscribe" })).toHaveAttribute("href", "/subscribe");
    expect(screen.getByRole("button", { name: "Manage subscription" })).toBeEnabled();
    expect(screen.queryByText("$29.00")).not.toBeInTheDocument();
  });

  const showTrial = (trial: { active: boolean; daysRemaining: number }, paid: Partial<typeof subscription> & { accessReason?: string; hasSubscribed?: boolean } = {}) => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url.endsWith("/current")
        ? { ...billing, trial: { ...trial, expiresAt: "2026-11-01T00:00:00.000Z" },
            subscription: { ...subscription, plan: null, status: "none", basePriceCents: null, hasBillingCustomer: false, ...paid } }
        : { organizationId: "org_1", spending: { currentDollars: 0 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
  };

  it("names a running trial as the plan", async () => {
    showTrial({ active: true, daysRemaining: 12 });
    expect(await screen.findByRole("heading", { name: "Free trial" })).toBeInTheDocument();
    expect(screen.getByText("12 days left")).toBeInTheDocument();
    expect(screen.queryByText(/No active plan|Not subscribed/)).not.toBeInTheDocument();
  });

  it("tells an organization that never subscribed that its trial ended, not a subscription", async () => {
    showTrial({ active: false, daysRemaining: 0 });
    expect(await screen.findByText("Trial ended")).toBeInTheDocument();
    expect(screen.getByText(/Your free trial has ended\. Your monitors are paused .* Check details are kept for 7 days, and outage records for longer\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Choose a plan" })).toHaveAttribute("href", "/subscribe");
    expect(screen.queryByText(/subscription ended|Your subscription has ended|Resubscribe/i)).not.toBeInTheDocument();
  });

  it("keeps the ended-subscription message when a paid plan followed the trial", async () => {
    showTrial({ active: false, daysRemaining: 0 }, { status: "canceled", accessReason: "canceled_expired" });
    expect(await screen.findByText("Subscription ended")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Resubscribe" })).toBeInTheDocument();
  });

  it("says the subscription ended when a plan was revoked with no end date", async () => {
    showTrial({ active: false, daysRemaining: 0 }, { status: "none", hasSubscribed: true });
    expect(await screen.findByText("Subscription ended")).toBeInTheDocument();
    expect(screen.getByText(/Your subscription has ended/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Resubscribe" })).toBeInTheDocument();
    expect(screen.queryByText(/trial has ended|Trial ended/)).not.toBeInTheDocument();
  });

  it.each(["active", "past_due"])("does not call a %s subscription ended when its access could not be confirmed", async (status) => {
    showTrial({ active: false, daysRemaining: 0 }, { status, hasSubscribed: true });
    expect(await screen.findByText("No active plan")).toBeInTheDocument();
    expect(screen.queryByText(/Trial ended|Subscription ended|has ended|Resubscribe/)).not.toBeInTheDocument();
  });

  it("shows a lapsed organization the ended state, not exhausted usage", async () => {
    const zero = { used: 40, included: 0, overage: 40, percentage: 0 };
    const none = { current: 3, limit: 0, remaining: 0, percentage: 0 };
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url.endsWith("/current")
        ? { ...billing, trial: null,
            subscription: { ...subscription, plan: null, status: "canceled", accessReason: "canceled_expired", basePriceCents: null, hasBillingCustomer: false },
            usage: { playwrightMinutes: zero, k6VuMinutes: zero, aiCredits: zero, sreInvestigations: zero },
            limits: { monitors: none, statusPages: none, projects: none, teamMembers: none } }
        : { organizationId: "org_1", spending: { currentDollars: 500, hardStopEnabled: true, isAtLimit: true, limitDollars: 100 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    expect(await screen.findByText("Subscription ended")).toBeInTheDocument();
    expect(screen.getByText(/Your subscription has ended/)).toBeInTheDocument();
    const resubscribe = screen.getByRole("link", { name: "Resubscribe" });
    expect(resubscribe).toHaveAttribute("href", "/subscribe");
    resubscribe.focus();
    expect(resubscribe).toHaveFocus();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText(/100%|Usage this period|Trial usage|Resource limits|Paused at cap/i)).not.toBeInTheDocument();
  });

  it("compares all billable meters before suggesting Pro", async () => {
    fetchMock.mockImplementation(async (url: string) => ({ ok: true, json: async () =>
      url.endsWith("/current") ? { ...billing, usage: { ...billing.usage,
        playwrightMinutes: { ...meter, used: 11000 },
        k6VuMinutes: { ...meter, used: 76000 },
        sreInvestigations: { ...meter, used: 102 },
      } } : url.endsWith("/pricing") ? pricing : { organizationId: "org_1", spending: { currentDollars: 300 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByText("$329.00");
    expect(await screen.findByText(/Pro would cost about \$122.50/)).toHaveTextContent("$206.50 less");
    expect(screen.getByRole("link", { name: "Compare plans" })).toHaveAttribute("href", "/subscribe");
    // A click is what a touch tap dispatches; hover/focus-only UI fails here.
    fireEvent.click(screen.getByRole("button", { name: "Plan details" }));
    expect(await screen.findByText(/this organization only/)).toBeInTheDocument();
  });

  it("shows retention in plan details without billing bullets on the unlimited plan", async () => {
    fetchMock.mockImplementation(async (url: string) => ({ ok: true, json: async () =>
      url.endsWith("/current") ? { ...billing, subscription: { ...subscription, plan: "unlimited", basePriceCents: null } }
        : url.endsWith("/pricing") ? pricing : { organizationId: "org_1", spending: { currentDollars: 0 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    fireEvent.click(await screen.findByRole("button", { name: "Plan details" }));
    expect(await screen.findByText(/Check details kept/)).toBeInTheDocument();
    expect(screen.queryByText(/this organization only/)).not.toBeInTheDocument();
  });

  it.each([["active", "Renews"], ["canceled", "Ends"], ["past_due", "Period ends"]])("names the end date and time zone of %s plans next to the days left", async (status, verb) => {
    const end = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    fetchMock.mockImplementation(async (url: string) => ({ ok: true, json: async () =>
      url.endsWith("/current") ? { ...billing, subscription: { ...subscription, status, currentPeriodEnd: end } }
        : url.endsWith("/pricing") ? pricing : { organizationId: "org_1", spending: { currentDollars: 0 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    fireEvent.click(await screen.findByRole("button", { name: "Plan details" }));
    const expected = new Date(end).toLocaleString("en-US", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
    expect(await screen.findByText(`10 days left in this billing period. ${verb} ${expected}.`)).toBeInTheDocument();
  });

  it("does not overstate Pro K6 cost at a floating-point boundary", async () => {
    fetchMock.mockImplementation(async (url: string) => ({ ok: true, json: async () =>
      url.endsWith("/current") ? { ...billing, usage: { ...billing.usage,
        k6VuMinutes: { ...meter, used: 75028 },
      } } : url.endsWith("/pricing") ? pricing : { organizationId: "org_1", spending: { currentDollars: 300 } },
    }));
    render(<SubscriptionTab currentUserRole="org_owner" />);
    expect(await screen.findByText(/Pro would cost about \$99.07/)).toHaveTextContent("$229.93 less");
  });

  it("keeps billing available when the optional plan comparison fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/pricing")) throw new Error("Pricing unavailable");
      return { ok: true, json: async () => url.endsWith("/current") ? billing : { organizationId: "org_1", spending: { currentDollars: 300 } } };
    });
    render(<SubscriptionTab currentUserRole="org_owner" />);
    await screen.findByText("$329.00");
    expect(screen.queryByRole("link", { name: "Compare plans" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manage subscription" })).toBeEnabled();
  });

  it("renders monthly organization pricing and precise fractional rates on the plan selection page", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({
      plans: [{ ...pricing.plans[0], name: "Pro", interval: "month", description: "Growing teams",
        features: { ...pricing.plans[0].features, monitors: 100, aiCredits: 300, teamMembers: 25,
          projects: 50, monitorDataRetention: "7d raw / 90d metrics", jobDataRetention: "90d" },
      }],
      featureComparison: [],
      overagePricing: {
        plus: { playwrightMinutes: 0.03, k6VuMinutes: 0.005, sreInvestigationUnits: 0.5 },
        pro: { playwrightMinutes: 0.02, k6VuMinutes: 0.0025, sreInvestigationUnits: 0.5 },
      },
    }) });
    render(<SubscribePage />);
    expect(await screen.findByText(/Prices in USD, before tax/)).toBeInTheDocument();
    expect(screen.getByText(/Overage:.*\$2.50 per 1,000 VU-min/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Enterprise" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Contact sales" })).toHaveAttribute("href", "mailto:hello@supercheck.io?subject=Supercheck%20Cloud%20Enterprise%20enquiry");
    expect(screen.queryByText(/annual/i)).not.toBeInTheDocument();
  });
  it("does not let an invited member start a personal subscription for the organization", async () => {
    mockUseOrganizations.mockReturnValue({ activeOrganization: { id: "org_1", name: "Invited organization", role: "project_editor", subscriptionStatus: "none" }, isPending: false, isError: false });
    render(<SubscribePage />);
    expect(await screen.findByRole("heading", { name: "Invited organization" })).toBeInTheDocument();
    expect(screen.getByText(/Only this organization's owner can subscribe/)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Subscribe to Pro" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/billing/checkout", expect.anything());
  });

  it("directs an existing paid owner to manage the plan instead of buying it again", async () => {
    mockUseOrganizations.mockReturnValue({ activeOrganization: { id: "org_1", name: "Paid organization", role: "org_owner", subscriptionStatus: "active" }, isPending: false, isError: false });
    render(<SubscribePage />);
    expect(await screen.findByRole("link", { name: "Manage subscription" })).toHaveAttribute("href", "/org-admin?tab=subscription");
    expect(screen.queryByRole("button", { name: "Subscribe to Pro" })).not.toBeInTheDocument();
  });

});
