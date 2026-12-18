import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsTab } from "./settings-tab";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isSelfHosted: true }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "project" }));
jest.mock("@/actions/verify-status-page-domain", () => ({ verifyStatusPageDomain: jest.fn() }));
jest.mock("@/actions/get-status-page-certificate-status", () => ({ getStatusPageCertificateStatus: jest.fn() }));

const base = {
  id: "page", name: "Status", headline: null, pageDescription: null, supportUrl: null, timezone: "UTC",
  allowPageSubscribers: true, allowEmailSubscribers: true, allowWebhookSubscribers: true, allowSlackSubscribers: true,
  allowIncidentSubscribers: true, allowRssFeed: true, customDomain: null, customDomainVerified: false, language: "en",
  cssBodyBackgroundColor: null, cssFontColor: null, cssGreens: null, cssYellows: null, cssOranges: null, cssBlues: null,
  cssReds: null, faviconLogo: null, transactionalLogo: null,
};

const renderTab = (over: Partial<typeof base>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsTab statusPage={{ ...base, ...over }} canUpdate />
    </QueryClientProvider>,
  );

it("offers incident subscriptions while page subscriptions are on", () => {
  renderTab({});
  expect(screen.getByRole("switch", { name: "Allow incident subscriptions" })).toBeEnabled();
  expect(screen.queryByText("Turn on page subscriptions to use this.")).not.toBeInTheDocument();
});

it("disables incident subscriptions with an explanation while page subscriptions are off", () => {
  renderTab({ allowPageSubscribers: false });
  expect(screen.getByRole("switch", { name: "Allow incident subscriptions" })).toBeDisabled();
  expect(screen.getByText("Turn on page subscriptions to use this.")).toBeInTheDocument();
});
