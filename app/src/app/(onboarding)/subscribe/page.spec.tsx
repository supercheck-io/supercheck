import { useQuery } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cleanup } from "@testing-library/react";
import { useOrganizations } from "@/hooks/use-organizations";
import { freePlanText, trialEndedText } from "@/lib/billing/trial-copy";
import { toast } from "sonner";
import SubscribePage from "./page";

const assign = jest.fn();
jest.mock("@/lib/auth/hard-navigate", () => ({ hardNavigate: (url: string) => assign(url) }));
let mockProjectId: string | null = null;
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContextSafe: () => (mockProjectId ? { currentProject: { id: mockProjectId } } : null),
}));

jest.mock("@/hooks/use-organizations", () => ({ useOrganizations: jest.fn() }));

const pricing = {
  plans: ["plus", "pro"].map((id) => ({
    id,
    name: id === "plus" ? "Plus" : "Pro",
    price: id === "plus" ? 29 : 99,
    interval: "month",
    description: "Managed testing and monitoring",
    features: {
      monitors: 50,
      playwrightMinutes: 3000,
      k6VuMinutes: 30000,
      aiCredits: 500,
      sreInvestigationUnits: 100,
      concurrentExecutions: 5,
      teamMembers: 5,
      projects: 10,
      statusPages: 5,
      statusPageSubscribers: 1000,
      monitorDataRetention: "7 days raw / 30 days metrics",
      jobDataRetention: "30 days",
      customDomains: true,
      support: "Email support",
    },
    overagePricing: {
      playwrightMinutes: 0.01,
      k6VuMinutes: 0.002,
      aiCredits: 0,
      sreInvestigationUnits: 0.25,
    },
  })),
  featureComparison: [],
  faqs: [
    { question: "Is there a free trial?", answer: "Yes. Every new Cloud organization starts with a 30-day free trial." },
    { question: "Can I change plans?", answer: "The organization owner can change plans in Manage subscription." },
  ],
  trial: {
    durationDays: 30,
    highlights: ["5 monitors, checked at most every 5 minutes", "1,000 browser minutes for Playwright tests and synthetic monitors"],
  },
};

const mockInvalidateQueries = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: jest.fn(),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

function subscriptionAccessFixture() {
  const org = (useOrganizations as jest.Mock)().activeOrganization;
  const isActive =
    org?.subscriptionStatus === "active" ||
    org?.subscriptionStatus === "past_due" ||
    (org?.subscriptionStatus === "canceled" &&
      new Date(org.subscriptionEndsAt).getTime() > Date.now());
  return {
    data: org
      ? {
          organizationId: org.id,
          isActive: Boolean(isActive),
          plan: isActive ? "plus" : null,
          status: org.subscriptionStatus ?? "none",
          subscriptionEndsAt: org.subscriptionEndsAt,
          reason: isActive
            ? "active"
            : org.subscriptionStatus === "canceled"
              ? "canceled_expired"
              : "inactive",
        }
      : undefined,
    isPending: !org,
    isError: false,
    refetch: jest.fn(),
  };
}

/** A plan line whose leading amount is in its own bold span: match the element that holds the whole line. */
const featureLine = (text: string) => (_: string, element: Element | null) =>
  element?.textContent === text && ![...element.children].some((child) => child.textContent === text);

describe("signup plan selection", () => {
  const originalFetch = global.fetch;
  const mockFetch = jest.fn();
  const mockUseOrganizations = useOrganizations as jest.Mock;
  const organization = {
    id: "org-default",
    name: "My team",
    role: "org_owner",
    subscriptionStatus: null,
  };

  beforeEach(() => {
    mockInvalidateQueries.mockReset().mockResolvedValue(undefined);
    (useQuery as jest.Mock)
      .mockReset()
      .mockImplementation(subscriptionAccessFixture);
    jest.clearAllMocks();
    mockUseOrganizations.mockReturnValue({
      activeOrganization: organization,
      isPending: false,
      isError: false,
    });
    mockFetch
      .mockReset()
      .mockResolvedValue({ ok: true, json: async () => pricing });
    global.fetch = mockFetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  async function openPage() {
    render(<SubscribePage />);
    return screen.findByRole("button", { name: "Subscribe to Plus" });
  }

  it("lets an owner review plans and explains the separate AI meters", async () => {
    expect(await openPage()).toBeEnabled();
    expect(
      screen.getByRole("heading", { name: "Plus", level: 2 }),
    ).toBeVisible();
    expect(
      screen.getAllByText(featureLine("500 AI credits/month, fair use")),
    ).toHaveLength(2);
    expect(
      screen.getAllByText(featureLine("100 completed AI SRE investigations/month")),
    ).toHaveLength(2);
    expect(screen.queryByText("Most Popular")).not.toBeInTheDocument();
    expect(screen.queryByText("Popular")).not.toBeInTheDocument();
    expect(screen.getAllByText(featureLine("5 status pages with custom domains, 1,000 subscribers each"))).toHaveLength(2);
    expect(screen.getAllByText(featureLine("5 concurrent runs"))).toHaveLength(2);
    expect(screen.getByText(featureLine("$70 default overage cap"))).toBeVisible();
    expect(screen.getByText(featureLine("$300 default overage cap"))).toBeVisible();
    expect(screen.getAllByText(/^Overage: \$0\.01\/min Playwright, \$2\.00 per 1,000 VU-min k6, \$0\.25\/investigation AI SRE/)).toHaveLength(2);
    expect(screen.getByText(/Priced per organization/)).toBeVisible();
    expect(screen.getByText(/Prices in USD, before tax/)).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Compare plans in detail" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Compare all features and overage rates/ }),
    ).toHaveAttribute("href", "https://supercheck.io/pricing#compare");
    expect(
      screen.getByRole("link", { name: "Terms of service" }),
    ).toHaveAttribute("href", "https://supercheck.io/terms");
    expect(
      screen.getByRole("link", { name: "Contact sales" }),
    ).toHaveAttribute("href", "mailto:hello@supercheck.io?subject=Supercheck%20Cloud%20Enterprise%20enquiry");
  });

  it("keeps the external-tab notice accessible without repeating it visually", async () => {
    await openPage();
    const comparison = screen.getByRole("link", {
      name: /Compare all features and overage rates/,
    });
    expect(comparison).toHaveAttribute("target", "_blank");
    expect(comparison.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(comparison.querySelector(".sr-only")).toHaveTextContent(
      "opens in a new tab",
    );
  });

  it.each(["org_admin", "project_editor", "project_viewer"])(
    "prevents checkout for an invited %s",
    async (role) => {
      mockUseOrganizations.mockReturnValue({
        activeOrganization: { ...organization, role },
        isPending: false,
        isError: false,
      });
      const button = await openPage();
      expect(button).toBeDisabled();
      expect(
        screen.queryByText(/Choose a plan to activate/),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText(/Only this organization's owner can subscribe/),
      ).toBeVisible();
      fireEvent.click(button);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { subscriptionStatus: "active" },
    { subscriptionStatus: "past_due" },
    {
      subscriptionStatus: "canceled",
      subscriptionEndsAt: "2999-01-01T00:00:00Z",
    },
  ])("avoids a duplicate subscription for %j", async (status) => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: { ...organization, ...status },
      isPending: false,
      isError: false,
    });
    render(<SubscribePage />);
    await screen.findByRole("link", { name: "Manage subscription" });
    expect(
      screen.queryByRole("button", { name: "Subscribe to Plus" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Manage subscription" }),
    ).toHaveAttribute("href", "/org-admin?tab=subscription");
    expect(
      screen.queryByText(/Choose a plan to activate/),
    ).not.toBeInTheDocument();
  });

  it.each([
    { activeOrganization: null, isPending: true, isError: false },
    { activeOrganization: null, isPending: false, isError: true },
    { activeOrganization: null, isPending: false, isError: false },
  ])("waits for verified organization ownership: %j", async (state) => {
    mockUseOrganizations.mockReturnValue(state);
    expect(await openPage()).toBeDisabled();
  });

  it("sets up a missing default organization before checkout", async () => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: null,
      isPending: false,
      isError: false,
    });
    mockFetch.mockImplementation(async (url: string) =>
      url === "/api/auth/setup-defaults"
        ? { ok: true, json: async () => ({ success: true }) }
        : { ok: true, json: async () => pricing },
    );
    render(<SubscribePage />);
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith("/api/auth/setup-defaults", {
        method: "POST",
      }),
    );
    await waitFor(() =>
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ["organizations"],
      }),
    );
  });

  describe("when the default organization cannot be set up", () => {
    const noOrganization = () =>
      mockUseOrganizations.mockReturnValue({ activeOrganization: null, isPending: false, isError: false });
    const setupCalls = () => mockFetch.mock.calls.filter(([url]) => url === "/api/auth/setup-defaults");

    it.each([
      ["a non-OK response", async () => ({ ok: false, status: 403, json: async () => ({}) })],
      ["a network error", async () => { throw new Error("offline"); }],
    ])("tells the user and lets them retry after %s", async (_name, failure) => {
      noOrganization();
      jest.spyOn(console, "warn").mockImplementation(() => {});
      let fail = true;
      mockFetch.mockImplementation(async (url: string) => {
        if (url !== "/api/auth/setup-defaults") return { ok: true, json: async () => pricing };
        if (fail) return failure();
        return { ok: true, json: async () => ({ success: true }) };
      });
      render(<SubscribePage />);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/couldn't finish setting up your default organization/);
      expect(screen.queryByText(/This page will update automatically/)).not.toBeInTheDocument();
      expect(setupCalls()).toHaveLength(1);

      fail = false;
      fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
      await waitFor(() => expect(setupCalls()).toHaveLength(2));
      await waitFor(() => expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["organizations"] }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("does not retry on its own", async () => {
      noOrganization();
      mockFetch.mockImplementation(async (url: string) =>
        url === "/api/auth/setup-defaults" ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => pricing },
      );
      render(<SubscribePage />);
      await screen.findByRole("alert");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(setupCalls()).toHaveLength(1);
    });
  });

  it("sends a valid next to checkout and drops an invalid one", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {}); // jsdom does not implement navigation
    const monitor = "/monitors/create?type=website&url=https%3A%2F%2Fex.com%2F&name=ex.com";
    mockFetch.mockImplementation(async (url: string) =>
      url === "/api/billing/checkout"
        ? { ok: true, json: async () => ({ url: "https://checkout.example.test/session" }) }
        : { ok: true, json: async () => pricing },
    );
    window.history.pushState({}, "", `/subscribe?next=${encodeURIComponent(monitor)}`);
    fireEvent.click(await openPage());
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith("/api/billing/checkout", expect.anything()));
    const body = JSON.parse(mockFetch.mock.calls.find(([url]) => url === "/api/billing/checkout")![1].body);
    expect(body.next).toBe(monitor);
    window.history.pushState({}, "", "/subscribe?next=https%3A%2F%2Fevil.example");
    cleanup();
    mockFetch.mockClear();
    fireEvent.click(await openPage());
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith("/api/billing/checkout", expect.anything()));
    const second = JSON.parse(mockFetch.mock.calls.find(([url]) => url === "/api/billing/checkout")![1].body);
    expect(second).not.toHaveProperty("next");
    window.history.pushState({}, "", "/");
  });

  it("re-enables checkout when the page is restored from the back/forward cache", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {}); // jsdom does not implement navigation
    mockFetch.mockImplementation(async (url: string) =>
      url === "/api/billing/checkout"
        ? { ok: true, json: async () => ({ url: "https://checkout.example.test/session" }) }
        : { ok: true, json: async () => pricing },
    );
    const button = await openPage();
    fireEvent.click(button);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith("/api/billing/checkout", expect.anything()));
    await waitFor(() => expect(screen.getByRole("button", { name: /Subscribe to Pro/ })).toBeDisabled());

    // A normal page show (not a restore) leaves the latch alone...
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(screen.getByRole("button", { name: /Subscribe to Pro/ })).toBeDisabled();

    // ...a restore from the cache releases it.
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Subscribe to Pro/ })).toBeEnabled());
    expect(screen.getByRole("button", { name: /Subscribe to Plus/ })).toBeEnabled();
  });

  it.each(["2020-01-01T00:00:00Z", null, "invalid"])(
    "explains expired access and allows resubscription: %s",
    async (subscriptionEndsAt) => {
      mockUseOrganizations.mockReturnValue({
        activeOrganization: {
          ...organization,
          subscriptionStatus: "canceled",
          subscriptionEndsAt,
        },
        isPending: false,
        isError: false,
      });
      render(<SubscribePage />);
      expect(
        await screen.findByRole("button", { name: "Resubscribe to Plus" }),
      ).toBeEnabled();
      expect(
        screen.getByRole("heading", { name: "Restore your subscription" }),
      ).toBeVisible();
      expect(
        screen.getByText(`Your subscription has ended. ${freePlanText()}`),
      ).toBeVisible();
    },
  );

  it("recognizes a terminated subscription whose plan was cleared by a webhook", async () => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: {
        ...organization,
        subscriptionStatus: "none",
        subscriptionEndsAt: "2020-01-01T00:00:00Z",
      },
      isPending: false,
      isError: false,
    });
    render(<SubscribePage />);
    expect(
      await screen.findByRole("button", { name: "Resubscribe to Plus" }),
    ).toBeEnabled();
  });

  it("keeps existing billing reachable when plan pricing is unavailable", async () => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: { ...organization, subscriptionStatus: "active" },
      isPending: false,
      isError: false,
    });
    mockFetch.mockResolvedValueOnce({ ok: false });
    render(<SubscribePage />);
    expect(
      await screen.findByRole("link", { name: "Manage subscription" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Subscribe to Plus" }),
    ).not.toBeInTheDocument();
  });

  describe("free trial", () => {
    const withTrial = (trial: {
      active: boolean;
      expiresAt: string;
      daysRemaining: number;
    }) =>
      (useQuery as jest.Mock).mockImplementation(() => {
        const base = subscriptionAccessFixture();
        return { ...base, data: { ...base.data, trial } };
      });

    it("keeps the trial badge blue when an ended subscription coexists with a running trial", async () => {
      (useQuery as jest.Mock).mockImplementation(() => {
        const base = subscriptionAccessFixture();
        return {
          ...base,
          data: {
            ...base.data,
            isActive: false,
            plan: null,
            status: "canceled",
            subscriptionEndsAt: "2020-01-01T00:00:00.000Z",
            trial: { active: true, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 6 },
          },
        };
      });
      render(<SubscribePage />);
      await screen.findByRole("button", { name: "Subscribe to Plus" });
      expect(screen.queryByRole("button", { name: "Resubscribe to Plus" })).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 1, name: "Choose your plan" })).toBeVisible();
      expect(screen.getByText("Free trial, 6 days left")).toHaveClass("text-blue-700");
    });

    it("shows the days left and lets the owner continue with the trial", async () => {
      withTrial({
        active: true,
        expiresAt: "2026-11-15T00:00:00.000Z",
        daysRemaining: 6,
      });
      await openPage();
      expect(screen.getByText("Free trial, 6 days left")).toBeVisible();
      // Status tone: info while the trial runs, warning once it ends.
      expect(screen.getByText("Free trial, 6 days left")).toHaveClass("text-blue-700");
      expect(screen.getAllByText(/6 days left/)).toHaveLength(1);
      pricing.faqs.forEach(({ question }) => expect(screen.getByText(question)).toBeInTheDocument());
      expect(screen.getByText("Your 30-day free trial includes")).toBeVisible();
      expect(screen.getByText("5 monitors, checked at most every 5 minutes")).toBeVisible();
      expect(screen.getByText(/Custom domains are on paid\s+plans/)).toBeVisible();
      expect(screen.queryByText(/single sign-on/i)).not.toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: /Continue with your trial/ }),
      ).toHaveAttribute("href", "/");
      expect(
        screen.getByRole("button", { name: "Subscribe to Plus" }),
      ).toBeEnabled();
    });

    describe("Continue with your trial destination", () => {
      beforeEach(() => {
        assign.mockReset();
        withTrial({ active: true, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 6 });
      });
      afterEach(() => {
        mockProjectId = null;
      });
      const setupStatus = (status: string | Error) =>
        mockFetch.mockImplementation(async (url: string) => {
          if (url !== "/api/projects/p1/setup") return { ok: true, json: async () => pricing };
          if (status instanceof Error) throw status;
          return { ok: true, json: async () => ({ state: { status } }) };
        });
      const clickContinue = async () => {
        await openPage();
        fireEvent.click(screen.getByRole("link", { name: /Continue with your trial/ }));
      };

      it("opens setup for a project that has not started it", async () => {
        mockProjectId = "p1";
        setupStatus("not_started");
        await clickContinue();
        await waitFor(() => expect(assign).toHaveBeenCalledWith("/setup"));
      });

      it.each(["in_progress", "completed"])("stays on the dashboard when setup is %s", async (status) => {
        mockProjectId = "p1";
        setupStatus(status);
        await clickContinue();
        await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
      });

      it("falls back to the dashboard on error or without a project", async () => {
        mockProjectId = "p1";
        setupStatus(new Error("boom"));
        await clickContinue();
        await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
        cleanup();
        assign.mockClear();
        mockProjectId = null;
        await clickContinue();
        await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
      });
    });

    it("explains what happened to an organization whose trial ended, and that nothing was deleted", async () => {
      withTrial({
        active: false,
        expiresAt: "2026-11-01T00:00:00.000Z",
        daysRemaining: 0,
      });
      await openPage();
      expect(
        screen.getByRole("heading", { name: "Your free trial has ended" }),
      ).toBeVisible();
      expect(screen.getByText("Trial ended")).toBeVisible();
      expect(screen.getByText("Trial ended")).toHaveClass("text-amber-800");
      expect(
        screen.getByText(trialEndedText()),
      ).toBeVisible();
      expect(screen.getByText(trialEndedText())).toHaveTextContent("paused, not deleted");
      expect(
        screen.queryByRole("link", { name: /Continue with your trial/ }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Is there a free trial?")).not.toBeInTheDocument();
      expect(screen.getByText("Can I change plans?")).toBeInTheDocument();
    });

    it("shows a Free plan organization its plan and how to keep using it", async () => {
      (useQuery as jest.Mock).mockReturnValue({
        data: {
          organizationId: organization.id,
          isActive: false,
          plan: null,
          status: "none",
          reason: "inactive",
          free: true,
          trial: null,
        },
        isPending: false,
        isError: false,
      });
      render(<SubscribePage />);
      expect(await screen.findByText("Free plan")).toBeVisible();
      expect(screen.getByText(freePlanText())).toBeVisible();
      expect(screen.getByRole("link", { name: /Continue on Free/ })).toHaveAttribute("href", "/");
    });

    it.each([
      ["a canceled plan", { status: "canceled", subscriptionEndsAt: "2026-11-20T00:00:00.000Z", hasSubscribed: true }],
      ["a revoked plan with no end date", { status: "none", subscriptionEndsAt: null, hasSubscribed: true }],
    ])("says the subscription ended, not the earlier trial: %s", async (_name, access) => {
      (useQuery as jest.Mock).mockImplementation(() => {
        const base = subscriptionAccessFixture();
        const trial = { active: false, expiresAt: "2026-10-01T00:00:00.000Z", daysRemaining: 0 };
        return { ...base, data: { ...base.data, isActive: false, plan: null, ...access, trial } };
      });
      render(<SubscribePage />);
      expect(await screen.findByRole("button", { name: "Resubscribe to Plus" })).toBeEnabled();
      expect(screen.getByRole("heading", { name: "Restore your subscription" })).toBeVisible();
      expect(screen.getByText("Subscription ended")).toBeVisible();
      expect(screen.getByText(`Your subscription has ended. ${freePlanText()}`)).toBeVisible();
      expect(screen.queryByText(/trial has ended|Trial ended|Check details are kept/)).not.toBeInTheDocument();
    });

    it("does not offer a trial to an organization that has none", async () => {
      (useQuery as jest.Mock).mockImplementation(() => subscriptionAccessFixture());
      await openPage();
      expect(screen.queryByText("Is there a free trial?")).not.toBeInTheDocument();
      expect(screen.getByText("Can I change plans?")).toBeInTheDocument();
    });

    it("does not call a trial an ended subscription", async () => {
      withTrial({
        active: false,
        expiresAt: "2026-11-01T00:00:00.000Z",
        daysRemaining: 0,
      });
      await openPage();
      expect(screen.queryByText("Subscription ended")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: "Restore your subscription" }),
      ).not.toBeInTheDocument();
    });
  });

  it.each([
    [{ subscriptionStatus: "past_due" }, "Payment overdue", "text-rose-700"],
    [{ subscriptionStatus: "active" }, "Active", "text-emerald-800"],
    [{ subscriptionStatus: "canceled", subscriptionEndsAt: "2999-01-01T00:00:00Z" }, "Cancellation scheduled", "text-amber-800"],
  ])("colours the status badge for %j", async (status, label, tone) => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: { ...organization, ...status },
      isPending: false,
      isError: false,
    });
    render(<SubscribePage />);
    expect(await screen.findByText(label)).toHaveClass(tone);
  });

  it("keeps overdue payments on the existing subscription", async () => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: { ...organization, subscriptionStatus: "past_due" },
      isPending: false,
      isError: false,
    });
    render(<SubscribePage />);
    expect(
      await screen.findByRole("heading", {
        name: "Update your payment method",
      }),
    ).toBeVisible();
    expect(screen.getByText(/keep your existing subscription/)).toBeVisible();
    expect(
      screen.queryByText(/Prices in USD, before tax/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Manage subscription" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Subscribe to Plus" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    "missing_plan",
    "invalid_plan",
    "polar_customer_missing",
    "polar_customer_invalid",
  ])(
    "offers billing recovery for denied existing subscriptions: %s",
    async (reason) => {
      mockUseOrganizations.mockReturnValue({
        activeOrganization: {
          ...organization,
          subscriptionStatus: "active",
          subscriptionPlan: null,
        },
        isPending: false,
        isError: false,
      });
      (useQuery as jest.Mock).mockReturnValue({
        data: {
          organizationId: organization.id,
          isActive: false,
          plan: null,
          status: "active",
          reason,
        },
        isPending: false,
        isError: false,
      });
      render(<SubscribePage />);
      expect(
        await screen.findByRole("heading", {
          name: "Review your billing setup",
        }),
      ).toBeVisible();
      expect(
        screen.queryByRole("link", { name: "Manage subscription" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: "Contact support about billing" }),
      ).toHaveAttribute("href", "mailto:hello@supercheck.io");
      expect(
        screen.getByRole("link", { name: "Contact support" }),
      ).toBeVisible();
      expect(screen.queryByText("Active")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Continue with/ }),
      ).not.toBeInTheDocument();
    },
  );

  it.each(["2020-01-01T00:00:00Z", null, "invalid"])(
    "allows recovery for an ended cancellation with incomplete billing data: %s",
    async (subscriptionEndsAt) => {
      (useQuery as jest.Mock).mockReturnValue({
        data: {
          organizationId: organization.id,
          isActive: false,
          plan: null,
          status: "canceled",
          reason: "missing_plan",
          subscriptionEndsAt,
        },
        isPending: false,
        isError: false,
      });
      render(<SubscribePage />);
      expect(
        await screen.findByRole("button", { name: "Resubscribe to Plus" }),
      ).toBeEnabled();
      expect(
        screen.queryByRole("heading", { name: "Review your billing setup" }),
      ).not.toBeInTheDocument();
    },
  );

  it("preserves duplicate-purchase protection for an incomplete cancellation in its paid period", async () => {
    (useQuery as jest.Mock).mockReturnValue({
      data: {
        organizationId: organization.id,
        isActive: false,
        plan: null,
        status: "canceled",
        reason: "missing_plan",
        subscriptionEndsAt: "2999-01-01T00:00:00Z",
      },
      isPending: false,
      isError: false,
    });
    render(<SubscribePage />);
    expect(
      await screen.findByRole("heading", { name: "Review your billing setup" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Resubscribe to/ }),
    ).not.toBeInTheDocument();
  });

  it("trusts server access over a stale organization summary", async () => {
    mockUseOrganizations.mockReturnValue({
      activeOrganization: { ...organization, subscriptionStatus: "active" },
      isPending: false,
      isError: false,
    });
    (useQuery as jest.Mock).mockReturnValue({
      data: {
        organizationId: organization.id,
        isActive: false,
        plan: null,
        status: "none",
        reason: "inactive",
      },
      isPending: false,
      isError: false,
    });
    expect(await openPage()).toBeEnabled();
  });

  it("blocks checkout while access is being checked", () => {
    (useQuery as jest.Mock).mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
    });
    render(<SubscribePage />);
    expect(screen.getByRole("status", { name: "Loading plans" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Continue with/ }),
    ).not.toBeInTheDocument();
  });

  it("offers retry rather than checkout after an access lookup error", async () => {
    const refetch = jest.fn();
    (useQuery as jest.Mock).mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      refetch,
    });
    render(<SubscribePage />);
    expect(
      screen.getByRole("heading", {
        name: "Unable to verify your subscription",
      }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: /Continue with/ }),
    ).not.toBeInTheDocument();
  });

  it("pins the access request and rejects another organization's response", async () => {
    await openPage();
    const { queryFn, queryKey } = (useQuery as jest.Mock).mock.calls[0][0];
    expect(queryKey).toEqual(["subscription-status", organization.id]);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ organizationId: "another-org", isActive: true }),
    });
    await expect(queryFn()).rejects.toThrow("Organization changed");
    expect(mockFetch).toHaveBeenLastCalledWith(
      "/api/subscription/status?organizationId=org-default",
    );
  });

  it("recovers from a failed plan lookup without exposing checkout", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false });
    render(<SubscribePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", { name: "Subscribe to Plus" }),
    ).toBeEnabled();
    expect(
      mockFetch.mock.calls.every(([url]) => url === "/api/billing/pricing"),
    ).toBe(true);
  });

  it("pins checkout to the displayed organization and allows retry after rejection", async () => {
    const button = await openPage();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "Organization context changed" }),
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Unable to start checkout", {
        description: "Organization context changed",
      }),
    );
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/billing/checkout",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ plan: "plus", organizationId: "org-default" }),
      }),
    );
    expect(button).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Subscribe to Pro" }),
    ).toBeEnabled();
  });
});
