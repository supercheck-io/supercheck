import { SETUP_FEATURES } from "@/lib/setup/features";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SubscriptionGuard, hasProductAccess, canBrowseProduct, useAccessPaused } from "./subscription-guard";
import { useAppConfig } from "@/hooks/use-app-config";

const pushMock = jest.fn();
let pathname = "/dashboard";

jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
    replace: jest.fn(),
    back: jest.fn(),
    prefetch: jest.fn(),
  }),
  usePathname: () => pathname,
}));

const mockUseAppConfig = useAppConfig as jest.MockedFunction<
  typeof useAppConfig
>;

function makeAppConfig(
  overrides: Partial<ReturnType<typeof useAppConfig>> = {},
): ReturnType<typeof useAppConfig> {
  return {
    config: {
      hosting: { selfHosted: false, cloudHosted: true },
      authProviders: {
        github: { enabled: false },
        google: { enabled: false },
      },
      registration: {
        signupEnabled: true,
        allowedEmailDomains: [],
      },
      showCommunityLinks: false,
      limits: {
        maxJobNotificationChannels: 10,
        maxMonitorNotificationChannels: 10,
        recentMonitorResultsLimit: undefined,
      },
      statusPage: {
        domain: "supercheck.io",
        customDomainTarget: "supercheck.io",
        hideBranding: false,
      },
    },
    isLoading: false,
    isFetched: true,
    error: null,
    isSelfHosted: false,
    isCloudHosted: true,
    isMcpEnabled: false,
    setupFeatures: SETUP_FEATURES,
    showCommunityLinks: false,
    isGithubEnabled: false,
    isGoogleEnabled: false,
    isSignupEnabled: true,
    allowedEmailDomains: [],
    emailVerification: true,
    maxJobNotificationChannels: 10,
    maxMonitorNotificationChannels: 10,
    recentMonitorResultsLimit: undefined,
    statusPageDomain: "supercheck.io",
    statusPageCnameTarget: "supercheck.io",
    hideStatusPageBranding: false,
    ...overrides,
  };
}

function renderGuard(props: Parameters<typeof SubscriptionGuard>[0]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <SubscriptionGuard {...props}>
        <div>Protected content</div>
      </SubscriptionGuard>
    </QueryClientProvider>,
  );
}

describe("SubscriptionGuard", () => {
  beforeEach(() => {
    pathname = "/dashboard";
    pushMock.mockReset();
    global.fetch = jest.fn() as unknown as typeof fetch;
    mockUseAppConfig.mockReturnValue(makeAppConfig());
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("lets a signed-in user reach Connected apps whatever the account state, so an app can always be disconnected", async () => {
    pathname = "/connected-apps";
    try {
      const fetchMock = global.fetch as unknown as jest.Mock;
      renderGuard({
        children: null,
        initialSubscriptionStatus: { isActive: false, plan: null },
        initialIsSelfHosted: false,
      });
      expect(screen.getByText("Protected content")).toBeInTheDocument();
      // Allowed routes skip the status check, so there is nothing to redirect on.
      expect(fetchMock).not.toHaveBeenCalledWith("/api/subscription/status");
      expect(pushMock).not.toHaveBeenCalled();
    } finally {
      pathname = "/dashboard";
    }
  });

  it("revalidates seeded cloud subscription state on mount", async () => {
    const fetchMock = global.fetch as unknown as jest.Mock;
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ isActive: false, plan: null }),
    });

    renderGuard({
      children: <div>Protected content</div>,
      initialSubscriptionStatus: { isActive: true, plan: "plus" },
      initialIsSelfHosted: false,
    });

    expect(screen.getByText("Protected content")).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/subscription/status");
    });

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/subscribe");
    });
  });

  it("skips the subscription query entirely in self-hosted mode", async () => {
    const fetchMock = global.fetch as unknown as jest.Mock;

    renderGuard({
      children: <div>Protected content</div>,
      initialSubscriptionStatus: { isActive: true, plan: "unlimited" },
      initialIsSelfHosted: true,
    });

    await waitFor(() => {
      expect(screen.getByText("Protected content")).toBeInTheDocument();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  describe("free trial", () => {
    const activeTrial = {
      active: true,
      expiresAt: "2026-11-15T00:00:00.000Z",
      daysRemaining: 9,
    };
    const endedTrial = {
      active: false,
      expiresAt: "2026-11-01T00:00:00.000Z",
      daysRemaining: 0,
    };

    it("keeps an unsubscribed organization with an active trial in the product", async () => {
      const fetchMock = global.fetch as unknown as jest.Mock;
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({ isActive: false, plan: null, trial: activeTrial }),
      });
      renderGuard({
        children: <div>Protected content</div>,
        initialSubscriptionStatus: {
          isActive: false,
          plan: null,
          trial: activeTrial,
        },
        initialIsSelfHosted: false,
      });
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith("/api/subscription/status"),
      );
      expect(screen.getByText("Protected content")).toBeInTheDocument();
      expect(pushMock).not.toHaveBeenCalled();
    });

    it("lets an organization whose trial ended keep looking at its data, without redirecting it", async () => {
      const fetchMock = global.fetch as unknown as jest.Mock;
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({ isActive: false, plan: null, trial: endedTrial }),
      });
      renderGuard({
        children: <div>Protected content</div>,
        initialSubscriptionStatus: {
          isActive: false,
          plan: null,
          trial: endedTrial,
        },
        initialIsSelfHosted: false,
      });
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith("/api/subscription/status"),
      );
      expect(screen.getByText("Protected content")).toBeInTheDocument();
      expect(pushMock).not.toHaveBeenCalled();
    });

    it("still sends an organization that never had a trial or plan to the subscribe page", async () => {
      const fetchMock = global.fetch as unknown as jest.Mock;
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({ isActive: false, plan: null, trial: null }),
      });
      renderGuard({
        children: <div>Protected content</div>,
        initialSubscriptionStatus: { isActive: false, plan: null, trial: null },
        initialIsSelfHosted: false,
      });
      await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/subscribe"));
    });

    it("forwards a pre-filled monitor form (path plus query) as next", async () => {
      const prev = pathname;
      pathname = "/monitors/create";
      const query = `?type=website&url=${encodeURIComponent("https://ex.com/a?b=1")}&name=ex.com`;
      window.history.pushState({}, "", `/monitors/create${query}`);
      (global.fetch as unknown as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ isActive: false, plan: null, trial: null }) });
      renderGuard({
        children: <div>Protected content</div>,
        initialSubscriptionStatus: { isActive: false, plan: null, trial: null },
        initialIsSelfHosted: false,
      });
      await waitFor(() =>
        expect(pushMock).toHaveBeenCalledWith(`/subscribe?next=${encodeURIComponent(`/monitors/create${query}`)}`),
      );
      window.history.pushState({}, "", "/");
      pathname = prev;
    });
  });
});

describe("hasProductAccess", () => {
  const trial = (active: boolean) => ({
    active,
    expiresAt: "2026-11-15T00:00:00.000Z",
    daysRemaining: active ? 5 : 0,
  });

  it.each([
    [{ isActive: true, plan: "plus" }, true],
    [{ isActive: false, plan: null, trial: trial(true) }, true],
    [{ isActive: false, plan: null, trial: trial(false) }, false],
    [{ isActive: false, plan: null, trial: null }, false],
    [{ isActive: false, plan: null }, false],
    [null, false],
    [undefined, false],
  ])("grants access for %j: %s", (status, expected) => {
    expect(hasProductAccess(status)).toBe(expected);
  });
});

describe("canBrowseProduct", () => {
  const trial = (active: boolean) => ({ active, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: active ? 5 : 0 });
  it.each([
    [{ isActive: true, plan: "plus" }, true],
    [{ isActive: false, plan: null, trial: trial(true) }, true],
    [{ isActive: false, plan: null, trial: trial(false) }, true],
    [{ isActive: false, plan: null, free: true, trial: null }, true],
    [{ isActive: false, plan: null, trial: null }, false],
    [null, false],
  ])("allows browsing for %j: %s", (status, expected) => {
    expect(canBrowseProduct(status)).toBe(expected);
  });
});

describe("useAccessPaused inside the guard", () => {
  const Probe = () => <p>paused: {String(useAccessPaused())}</p>;
  const ended = {
    isActive: false,
    plan: null,
    trial: { active: false, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 0 },
  };

  it.each([
    [false, "free", { ...ended, free: true }],
    [false, "billing", ended],
    [true, "null", { ...ended, free: true }],
  ])("reports an ended trial with self-hosted %s as %s", (selfHosted, expected, status) => {
    mockUseAppConfig.mockReturnValue(makeAppConfig({ isSelfHosted: selfHosted }));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => status }) as unknown as typeof fetch;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SubscriptionGuard initialSubscriptionStatus={status} initialIsSelfHosted={selfHosted}>
          <Probe />
        </SubscriptionGuard>
      </QueryClientProvider>,
    );
    expect(screen.getByText(`paused: ${expected}`)).toBeInTheDocument();
  });

  it.each([
    ["turns creating back on after someone chose a plan", { isActive: true, plan: "plus", status: "active", trial: null }, "null"],
    ["reports billing once a subscription could not be confirmed", { ...ended, status: "active", hasSubscribed: true }, "billing"],
  ])("on focus, %s", async (_name, next, expected) => {
    mockUseAppConfig.mockReturnValue(makeAppConfig());
    const freeEnded = { ...ended, free: true };
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => freeEnded });
    global.fetch = fetchMock as unknown as typeof fetch;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SubscriptionGuard initialSubscriptionStatus={freeEnded} initialIsSelfHosted={false}>
          <Probe />
        </SubscriptionGuard>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.getByText("paused: free")).toBeInTheDocument();

    fetchMock.mockResolvedValue({ ok: true, json: async () => next });
    window.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(screen.getByText(`paused: ${expected}`)).toBeInTheDocument());
  });
});
