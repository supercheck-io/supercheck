import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { SettingsTab } from "./settings-tab";
import { resetBrandingToDefaults, updateStatusPageSettings } from "@/actions/update-status-page-settings";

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
  cssReds: null, faviconLogo: null, transactionalLogo: null, address: null as string | null,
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

describe("someone else edits the same page", () => {
  type Page = ComponentProps<typeof SettingsTab>["statusPage"];
  const key = ["statusPage", "page", "detail"];
  const mockUpdate = jest.mocked(updateStatusPageSettings);
  const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } };

  // Like the real screen: the page comes from the detail query, `server` is what that query returns.
  const open = (over: Partial<Page> = {}) => {
    let server: Page = { ...base, ...over };
    let failing = false;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(key, { statusPage: server });
    function Screen() {
      const { data } = useQuery({ queryKey: key, queryFn: async () => {
        if (failing) throw new Error("offline");
        return { statusPage: server };
      }, staleTime: Infinity });
      return <SettingsTab statusPage={{ ...data!.statusPage }} canUpdate />;
    }
    render(<QueryClientProvider client={client}><Screen /></QueryClientProvider>);
    return {
      fail: () => { failing = true; },
      store: (saved: Partial<Page>) => { server = { ...server, ...saved }; },
      refetch: () => act(() => client.invalidateQueries({ queryKey: key })),
    };
  };
  const field = (name: string) => document.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
  const save = async () => {
    const calls = mockUpdate.mock.calls.length;
    fireEvent.click(await screen.findByRole("button", { name: /save/i }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(calls + 1));
    return mockUpdate.mock.calls[calls][0];
  };
  const saved = () => waitFor(() => expect(screen.queryByRole("button", { name: /save/i })).not.toBeInTheDocument());

  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdate.mockResolvedValue({ success: true, message: "ok" });
  });

  it("sends only the changed fields, with the values they had when the form was loaded", async () => {
    open({ headline: "Old" });
    type("headline", "New");
    type("pageDescription", "Text");
    expect(await save()).toEqual({
      statusPageId: "page", headline: "New", pageDescription: "Text", expected: { headline: "Old", pageDescription: null },
    });
  });

  it("shows the other person's change after a save that did not touch it", async () => {
    const { store } = open({ headline: "Old" });
    store({ headline: "Theirs" });
    type("pageDescription", "Mine");
    mockUpdate.mockImplementation(async () => { store({ pageDescription: "Mine" }); return { success: true, message: "ok" }; });
    await save();
    await saved();
    await waitFor(() => expect(field("headline")).toHaveValue("Theirs"));
    expect(field("pageDescription")).toHaveValue("Mine");
  });

  it("keeps the typed text and shows the reason when the save is refused", async () => {
    open({ headline: "Old" });
    mockUpdate.mockResolvedValue({ success: false, code: "stale", message: "Changed by someone else." });
    type("headline", "Mine");
    await save();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to save settings", { description: "Changed by someone else." }));
    expect(field("headline")).toHaveValue("Mine");
    // A refetch must not turn the other value into "what was loaded", or a second click would overwrite it.
    expect(await save()).toMatchObject({ expected: { headline: "Old" } });
  });

  it("does not take over a newer value of a field that is being edited", async () => {
    const { store, refetch } = open({ headline: "Old" });
    type("headline", "Mine");
    store({ headline: "Theirs" });
    await refetch();
    expect(field("headline")).toHaveValue("Mine");
    expect(await save()).toMatchObject({ headline: "Mine", expected: { headline: "Old" } });
  });

  it("follows a newer stored value while nothing is typed", async () => {
    const { store, refetch } = open({ headline: "Cached" });
    store({ headline: "Stored" });
    await refetch();
    await waitFor(() => expect(field("headline")).toHaveValue("Stored"));
    expect(screen.queryByRole("button", { name: /save/i })).not.toBeInTheDocument();
    type("headline", "New");
    expect(await save()).toMatchObject({ expected: { headline: "Stored" } });
  });

  it("can save the same fields twice in a row, also when the refresh after the first save failed", async () => {
    const { fail } = open({ headline: "Old", supportUrl: "mailto:old@example.com" });
    fail();
    type("headline", "First");
    type("supportUrl", "first@example.com");
    await save();
    await saved();
    type("headline", "");
    type("supportUrl", "second@example.com");
    expect(await save()).toMatchObject({
      headline: "", supportUrl: "second@example.com", expected: { headline: "First", supportUrl: "mailto:first@example.com" },
    });
    await saved();
    type("headline", "Third");
    expect(await save()).toEqual({ statusPageId: "page", headline: "Third", expected: { headline: null } });
  });

  it("can change a colour right after a branding reset", async () => {
    const { store } = open({ cssGreens: "#111111" });
    jest.mocked(resetBrandingToDefaults).mockImplementation(async () => {
      store({ cssGreens: "#2ecc71" });
      return { success: true, message: "ok" };
    });
    type("name", "Typed");
    fireEvent.click(screen.getByRole("button", { name: /reset/i }));
    await waitFor(() => expect(field("cssGreens")).toHaveValue("#2ecc71"));
    expect(field("name")).toHaveValue("Typed");
    type("cssGreens", "#00ff00");
    expect(await save()).toEqual({
      statusPageId: "page", name: "Typed", cssGreens: "#00ff00", expected: { name: "Status", cssGreens: "#2ecc71" },
    });
  });
});

describe("the address", () => {
  const open = (address: string | null, domain = "pages.example.com") =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsTab statusPage={{ ...base, address }} canUpdate statusPageDomain={domain} />
      </QueryClientProvider>,
    );
  const fetchBefore = global.fetch;
  beforeEach(() => {
    jest.mocked(updateStatusPageSettings).mockReset();
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ available: true }) })) as unknown as typeof fetch;
  });
  afterEach(() => { global.fetch = fetchBefore; });

  it("replaces the chosen address, and says what happens to the old one", async () => {
    jest.mocked(updateStatusPageSettings).mockResolvedValue({ success: true, message: "" });
    open("harbor-old");
    expect(screen.getByText("The address of this page")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "harbor-new" } });
    expect(screen.getByText(/harbor-old\.pages\.example\.com no longer opens this page/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() =>
      expect(updateStatusPageSettings).toHaveBeenCalledWith({ statusPageId: "page", address: "harbor-new", expected: { address: "harbor-old" } }, "project"),
    );
  });

  it("gives a page with only a generated address one, and says at the field when it is taken", async () => {
    jest.mocked(updateStatusPageSettings).mockResolvedValue({ success: false, code: "address_taken", message: "This address is taken. Choose another one." } as never);
    open(null);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "harbor-goods" } });
    expect(screen.queryByText(/no longer opens/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(await screen.findByText("This address is taken")).toBeInTheDocument();
  });

  it("is checked before the save", async () => {
    open(null);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "login" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(screen.getByLabelText("Address")).toBeInvalid());
    expect(updateStatusPageSettings).not.toHaveBeenCalled();
  });

  it("is not offered on an install without a status page domain", () => {
    open(null, "localhost");
    expect(screen.queryByLabelText("Address")).toBeNull();
  });
});
