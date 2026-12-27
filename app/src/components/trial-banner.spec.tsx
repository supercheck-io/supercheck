import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import catalog from "@/lib/billing/plan-catalog.json";
import {
  TrialBanner,
  trialBannerMessage,
  trialDaysLabel,
  TRIAL_ENDING_SOON_DAYS,
} from "./trial-banner";
import type { TrialStatus } from "./subscription-guard";

function renderBanner(
  initialTrial: TrialStatus | null,
) {
  global.fetch = jest
    .fn()
    .mockResolvedValue({
      ok: true,
      json: async () => ({ isActive: false, plan: null, trial: initialTrial }),
    }) as unknown as typeof fetch;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TrialBanner initialStatus={{ isActive: false, plan: null, trial: initialTrial }} />
    </QueryClientProvider>,
  );
}

const trial = (daysRemaining: number, active = true) => ({
  active,
  expiresAt: "2026-11-15T00:00:00.000Z",
  daysRemaining,
});

describe("trialBannerMessage", () => {
  it("counts the days left", () => {
    expect(trialBannerMessage(trial(9))).toBe(
      "Your free trial has 9 days left.",
    );
  });

  it("uses the singular for the last day", () => {
    expect(trialBannerMessage(trial(1))).toBe("Your free trial has 1 day left.");
  });

  it("says the trial ends today when no days are left", () => {
    expect(trialBannerMessage(trial(0))).toBe("Your free trial ends today.");
  });
});

describe("trialDaysLabel", () => {
  it.each([
    [0, "Ends today"],
    [-1, "Ends today"],
    [1, "1 day left"],
    [6, "6 days left"],
  ])("labels %i days as %s", (days, label) => {
    expect(trialDaysLabel(days)).toBe(label);
  });
});

describe("TrialBanner", () => {
  it("shows the remaining days with a way to choose a plan", () => {
    renderBanner(trial(9));
    expect(screen.getByRole("status")).toHaveTextContent("9 days left");
    expect(screen.getByRole("link", { name: "Choose a plan" })).toHaveAttribute(
      "href",
      "/subscribe",
    );
  });

  it("explains what the Free plan keeps after the trial", () => {
    renderBanner(trial(9));
    expect(screen.getByRole("status")).toHaveTextContent(
      `After that, the Free plan keeps up to ${catalog.free.limits.maxMonitors} uptime monitors and ${catalog.free.limits.maxStatusPages} status page running. Browser monitors, tests and jobs stop.`,
    );
  });

  it("emphasises the final days", () => {
    renderBanner(trial(TRIAL_ENDING_SOON_DAYS));
    expect(screen.getByRole("status").className).toContain("bg-warning/10");
    renderBanner(trial(10));
  });

  it("shows nothing without a trial or after it ended", () => {
    const { container, unmount } = renderBanner(null);
    expect(container).toBeEmptyDOMElement();
    unmount();
    const ended = renderBanner(trial(0, false));
    expect(ended.container).toBeEmptyDOMElement();
  });
});
