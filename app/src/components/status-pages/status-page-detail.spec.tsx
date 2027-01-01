import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { unpublishStatusPage } from "@/actions/publish-status-page";
import type { StatusPageMonitor } from "@/hooks/use-status-pages";

import { StatusPageDetail } from "./status-page-detail";

jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/actions/publish-status-page", () => ({
  publishStatusPage: jest.fn(),
  unpublishStatusPage: jest.fn(),
}));

jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isSelfHosted: true }) }));

jest.mock("next/navigation", () => ({
  usePathname: () => "/status-pages/page-1",
  useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const statusPage = {
  id: "5d6f6b1a-8bde-4f0f-9a0e-1a2b3c4d5e6f",
  name: "Checkout Status",
  subdomain: "checkout",
  address: null,
  status: "published",
  pageDescription: "Current checkout health.",
  headline: null,
  supportUrl: null,
  timezone: "UTC",
  allowPageSubscribers: true,
  allowEmailSubscribers: true,
  allowWebhookSubscribers: false,
  allowIncidentSubscribers: true,
  allowSlackSubscribers: false,
  allowRssFeed: false,
  notificationsFromEmail: null,
  notificationsEmailFooter: null,
  customDomain: null,
  customDomainVerified: null,
  language: "en",
  cssBodyBackgroundColor: null,
  cssFontColor: null,
  cssGreens: null,
  cssYellows: null,
  cssOranges: null,
  cssBlues: null,
  cssReds: null,
  faviconLogo: null,
  transactionalLogo: null,
  createdAt: null,
  updatedAt: null,
};

const monitors: StatusPageMonitor[] = [];

function renderDetail(overrides: { canUpdate?: boolean; onDataChange?: () => void } = {}) {
  return render(
    <StatusPageDetail
      statusPage={statusPage}
      statusPageDomain="example.com"
      monitors={monitors}
      components={[]}
      canUpdate={overrides.canUpdate ?? true}
      onDataChange={overrides.onDataChange}
    />,
  );
}

beforeEach(() => {
  jest.mocked(unpublishStatusPage).mockReset();
});

describe("StatusPageDetail destructive actions", () => {
  it("keeps the page published when the unpublish confirmation is cancelled", () => {
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));

    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: 'Unpublish "Checkout Status"?' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(unpublishStatusPage).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("unpublishes only after the confirmation is accepted", async () => {
    jest.mocked(unpublishStatusPage).mockResolvedValue({
      success: true,
      message: "Status page unpublished successfully",
      statusPage: {
        id: statusPage.id,
        name: statusPage.name,
        subdomain: statusPage.subdomain,
        status: "draft",
      },
    });
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));
    fireEvent.click(screen.getByRole("button", { name: "Unpublish page" }));

    await waitFor(() =>
      expect(unpublishStatusPage).toHaveBeenCalledWith(statusPage.id, false),
    );
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    );
  });

  it("archives only after the confirmation is accepted", async () => {
    jest.mocked(unpublishStatusPage).mockResolvedValue({
      success: true,
      message: "Status page unpublished successfully",
      statusPage: {
        id: statusPage.id,
        name: statusPage.name,
        subdomain: statusPage.subdomain,
        status: "archived",
      },
    });
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Archive" }));

    expect(
      screen.getByRole("heading", { name: 'Archive "Checkout Status"?' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Archive page" }));

    await waitFor(() =>
      expect(unpublishStatusPage).toHaveBeenCalledWith(statusPage.id, true),
    );
  });

  it("disables both dialog actions while the request is in flight", async () => {
    jest.mocked(unpublishStatusPage).mockReturnValue(new Promise(() => {}));
    renderDetail();

    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));
    fireEvent.click(screen.getByRole("button", { name: "Unpublish page" }));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Unpublish page" }),
      ).toBeDisabled(),
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("writes the state with a capital letter", () => {
    renderDetail();
    expect(screen.getByText("Published")).toBeInTheDocument();
  });

  it("cannot confirm without update permission", () => {
    renderDetail({ canUpdate: false });

    const trigger = screen.getByRole("button", { name: "Unpublish" });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute(
      "title",
      "You don't have permission to unpublish",
    );

    fireEvent.click(trigger);

    const archive = screen.getByRole("button", { name: "Archive" });
    expect(archive).toBeDisabled();
    expect(archive).toHaveAttribute(
      "title",
      "You don't have permission to archive",
    );
    fireEvent.click(archive);

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(unpublishStatusPage).not.toHaveBeenCalled();
  });
});

describe("StatusPageDetail cache refresh", () => {
  it("refreshes the status query after unpublishing", async () => {
    jest.mocked(unpublishStatusPage).mockResolvedValue({
      success: true,
      message: "ok",
      statusPage: { id: statusPage.id, name: statusPage.name, subdomain: statusPage.subdomain, status: "draft" },
    });
    const onDataChange = jest.fn();
    renderDetail({ onDataChange });

    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));
    fireEvent.click(screen.getByRole("button", { name: "Unpublish page" }));

    await waitFor(() => expect(onDataChange).toHaveBeenCalled());
  });
});

describe("StatusPageDetail tab from the URL", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));
  it("opens the tab named by ?tab= and falls back to Overview for unknown names", () => {
    window.history.replaceState(null, "", "/status-pages/sp?tab=incidents");
    const { unmount } = renderDetail();
    expect(screen.getByRole("tab", { name: "Status updates" })).toHaveAttribute("aria-selected", "true");
    unmount();
    window.history.replaceState(null, "", "/status-pages/sp?tab=nope");
    renderDetail();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("StatusPageDetail overview", () => {
  it("counts a monitor shared by two components once, in the singular", () => {
    const monitor = { id: "m-1", name: "Checkout API", type: "http_request", status: "up", target: "https://x.test", enabled: true } as unknown as StatusPageMonitor;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StatusPageDetail
          statusPage={statusPage}
          statusPageDomain="example.com"
          monitors={[]}
          components={[{ id: "c-1", name: "API", monitors: [monitor] }, { id: "c-2", name: "Web", monitors: [monitor] }] as never}
          canUpdate
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("1 monitor")).toBeInTheDocument();
  });

  it("names the copy button after what it copies", () => {
    renderDetail();
    expect(screen.getByRole("button", { name: "Copy status page URL" })).toBeInTheDocument();
  });

  it("keeps Archive secondary and only Unpublish destructive", () => {
    renderDetail();
    expect(screen.getByRole("button", { name: "Archive" })).not.toHaveClass("bg-destructive");
    expect(screen.getByRole("button", { name: "Unpublish" })).toHaveClass("bg-destructive");
  });
});

describe("StatusPageDetail settings tab", () => {
  const show = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StatusPageDetail statusPage={statusPage} statusPageDomain="example.com" monitors={monitors} components={[]} canUpdate />
      </QueryClientProvider>,
    );
  const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
  const headline = () => document.querySelector<HTMLInputElement>('[name="headline"]');

  it("keeps typed settings while another tab is open", () => {
    show();
    openTab("Settings");
    fireEvent.change(headline()!, { target: { value: "Typed" } });
    openTab("Overview");
    // Kept but not shown: out of the layout, the tab order and the accessibility tree.
    expect(headline()!.closest('[role="tabpanel"]')).toHaveClass("data-[state=inactive]:hidden");
    expect(headline()!.closest('[role="tabpanel"]')).toHaveAttribute("data-state", "inactive");
    openTab("Settings");
    expect(headline()).toHaveValue("Typed");
  });

  it("loads the settings only when they are opened, and lets go of them when nothing is typed", () => {
    show();
    expect(headline()).toBeNull();
    openTab("Settings");
    fireEvent.change(headline()!, { target: { value: "Typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    openTab("Overview");
    expect(headline()).toBeNull();
  });
});
