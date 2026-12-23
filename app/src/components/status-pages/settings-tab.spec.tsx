import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsTab } from "./settings-tab";
import { updateStatusPageSettings } from "@/actions/update-status-page-settings";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isSelfHosted: true }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "project" }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/actions/update-status-page-settings", () => ({ updateStatusPageSettings: jest.fn(), resetBrandingToDefaults: jest.fn() }));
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

describe("saving a custom domain", () => {
  const save = async (result: unknown) => {
    jest.mocked(updateStatusPageSettings).mockResolvedValue(result as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsTab statusPage={base} canUpdate statusPageDomain="pages.example.com" statusPageCnameTarget="cname.example.com" />
      </QueryClientProvider>,
    );
    expect(screen.queryByText("_supercheck-challenge.status.acme.test")).not.toBeInTheDocument();
    fireEvent.change(document.querySelector('input[name="customDomain"]')!, { target: { value: "status.acme.test" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
  };

  it("shows the ownership record and how to claim a hostname held by another page", async () => {
    await save({ success: false, code: "conflict", message: "This custom domain is already in use by another status page." });
    expect(await screen.findByText(/This hostname is held by another status page\. Add the TXT record/)).toBeInTheDocument();
    expect(screen.getByText("_supercheck-challenge.status.acme.test")).toBeInTheDocument();
    expect(document.querySelector('input[name="customDomain"]')).toHaveValue("status.acme.test");
  });

  it("keeps the records closed for any other failure", async () => {
    await save({ success: false, code: "validation", message: "Invalid" });
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } };
    await screen.findByRole("button", { name: /save/i });
    expect(toast.error).toHaveBeenCalledWith("Failed to save settings", { description: "Invalid" });
    expect(screen.queryByText(/held by another status page/)).not.toBeInTheDocument();
    expect(screen.queryByText("_supercheck-challenge.status.acme.test")).not.toBeInTheDocument();
  });
});
