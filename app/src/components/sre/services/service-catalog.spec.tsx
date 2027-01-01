import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import type { SreServiceListItem } from "@/actions/sre-services";

import { ServiceCatalog } from "./service-catalog";

const mockPush = jest.fn();

// Radix/cmdk use browser layout APIs that jsdom does not provide.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = jest.fn();
});

const mockReplace = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => "/services",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

jest.mock("@/components/sre/services/service-map", () => ({
  ServiceMap: ({ canUpdate }: { canUpdate: boolean }) => <div data-testid="service-map">map canUpdate={String(canUpdate)}</div>,
}));

jest.mock("@/actions/sre-services", () => ({
  archiveSreService: jest.fn(),
}));

jest.mock("@/components/sre/services/service-form-dialog", () => ({
  ServiceFormDialog: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) =>
    open ? <button data-testid="service-form" onClick={() => onOpenChange(false)}>close</button> : null,
}));

const service: SreServiceListItem = {
  id: "018f0000-0000-7000-8000-000000000001",
  name: "checkout-api",
  description: "Checkout service",
  tier: "1",
  environment: "production",
  ownerTeam: "payments",
  ownerUserId: null,
  repoUrl: null,
  otelServiceName: "checkout-api",
  slackChannel: null,
  status: "active",
  tags: ["payments"],
  createdAt: new Date("2026-07-10T12:00:00Z"),
  updatedAt: new Date("2026-07-10T12:00:00Z"),
};

describe("ServiceCatalog", () => {
  beforeEach(() => {
    // Each test is a new visit: the list keeps its filters with the history entry.
    window.history.replaceState(null, "", "/services");
    mockPush.mockClear();
    mockReplace.mockReset();
    mockSearch = "";
  });

  it("shows the health of each service, and only that in green", () => {
    const named = (name: string) => ({ ...service, id: name, name });
    render(<ServiceCatalog initialServices={["good", "bad", "empty", "new"].map(named)} health={{ good: "healthy", bad: "failing", empty: "unlinked" }} loadError={null} />);
    const row = (name: string) => screen.getByText(name).closest("tr")!;
    expect(within(row("good")).getByText("Healthy")).toHaveClass("bg-emerald-500/10");
    expect(within(row("good")).getByText("active")).toHaveClass("bg-muted");
    expect(within(row("bad")).getByText("Failing")).toBeInTheDocument();
    expect(within(row("empty")).getByText("Nothing linked")).toBeInTheDocument();
    const headers = screen.getAllByRole("columnheader").map((header) => header.textContent);
    expect(headers.indexOf("Health")).toBe(headers.indexOf("Status") + 1);

    fireEvent.click(within(screen.getByRole("columnheader", { name: "Health" })).getByRole("button"));
    expect(screen.getAllByRole("row").slice(1).map((line) => line.querySelector("td")!.textContent)).toEqual(["bad", "good", "empty", "new"]);
  });

  it("says when the health could not be loaded", () => {
    render(<ServiceCatalog initialServices={[service]} health={null} loadError={null} />);
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
  });

  it("switches between list and map through the URL", () => {
    const { rerender } = render(<ServiceCatalog initialServices={[service]} loadError={null} />);
    expect(screen.getByRole("tab", { name: "List" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("service-map")).not.toBeInTheDocument();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Map" }));
    expect(mockReplace).toHaveBeenCalledWith("/services?view=map", { scroll: false });

    mockSearch = "view=map";
    rerender(<ServiceCatalog initialServices={[service]} loadError={null} permissions={{ canCreate: false, canUpdate: true, canArchive: false }} />);
    expect(screen.getByRole("tab", { name: "Map" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("service-map")).toHaveTextContent("canUpdate=true");
    expect(screen.queryByText("checkout-api")).not.toBeInTheDocument();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "List" }));
    expect(mockReplace).toHaveBeenLastCalledWith("/services", { scroll: false });
  });

  it("shows each service's incidents over the last 30 days, and a dash for a row without a count", async () => {
    render(
      <ServiceCatalog
        initialServices={[
          { ...service, incidents30d: 4 },
          { ...service, id: "quiet", name: "quiet-api", incidents30d: 0 },
          { ...service, id: "fresh", name: "fresh-api" },
        ]}
        loadError={null}
      />,
    );
    await screen.findByText("checkout-api");
    expect(screen.getByText("Incidents (30d)")).toBeInTheDocument();
    expect(screen.getByTitle("4 in the last 30 days")).toHaveTextContent("4");
    expect(screen.getByTitle("0 in the last 30 days")).toHaveTextContent("0");
    const freshRow = screen.getByText("fresh-api").closest("tr") as HTMLElement;
    expect(within(freshRow).getByText("-", { selector: "span.tabular-nums" })).toBeInTheDocument();
  });

  it("keeps the no-services empty state, without the view toggle, in map view", () => {
    mockSearch = "view=map";
    render(<ServiceCatalog initialServices={[]} loadError={null} />);
    expect(screen.getByText("No services registered")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Map" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("service-map")).not.toBeInTheDocument();
  });

  it("hides archived services by default and shows them through the Status filter", async () => {
    render(
      <ServiceCatalog
        initialServices={[service, { ...service, id: "old", name: "legacy-api", status: "deprecated" }]}
        loadError={null}
      />,
    );
    await screen.findByText("checkout-api");
    expect(screen.getByText("Environment")).toBeInTheDocument();
    expect(screen.queryByText("legacy-api")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Status/, expanded: false }));
    fireEvent.click(screen.getByRole("option", { name: /Deprecated/ }));
    expect(screen.getByText("legacy-api")).toBeInTheDocument();
  });

  it("keeps table-backed filters and search clearing working", async () => {
    render(
      <ServiceCatalog
        initialServices={[
          service,
          {
            ...service,
            id: "other",
            name: "inventory-api",
            tier: "2",
            status: "deprecated",
          },
        ]}
        loadError={null}
      />,
    );
    await screen.findByText("checkout-api");
    fireEvent.click(
      screen.getByRole("button", { name: "Tier", expanded: false }),
    );
    fireEvent.click(screen.getByRole("option", { name: /Tier 1/ }));
    expect(screen.getByText("checkout-api")).toBeInTheDocument();
    expect(screen.queryByText("inventory-api")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Clear filters" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(
      screen.getByRole("button", { name: /^Status/, expanded: false }),
    );
    // Active is selected by default; swap it for Deprecated.
    fireEvent.click(screen.getByRole("option", { name: /Active/ }));
    fireEvent.click(screen.getByRole("option", { name: /Deprecated/ }));
    expect(screen.getByText("inventory-api")).toBeInTheDocument();
    expect(screen.queryByText("checkout-api")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Clear filters" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.change(screen.getByRole("textbox", { name: "Search services" }), {
      target: { value: "inventory" },
    });
    expect(screen.queryByText("checkout-api")).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Clear service search" }),
    );
    expect(screen.getByText("checkout-api")).toBeInTheDocument();
  });

  it("searches the fields advertised by the toolbar and sorts service names", async () => {
    render(
      <ServiceCatalog
        initialServices={[
          {
            ...service,
            name: "z-checkout",
            ownerTeam: "payments",
            tags: ["critical"],
            description: "Customer checkout",
          },
          {
            ...service,
            id: "other",
            name: "a-inventory",
            ownerTeam: "warehouse",
            tags: ["stock"],
            description: "Stock service",
          },
        ]}
        loadError={null}
      />,
    );
    await screen.findByText("z-checkout");
    const search = screen.getByRole("textbox", { name: "Search services" });
    for (const value of ["payments", "critical", "Customer checkout"]) {
      fireEvent.change(search, { target: { value } });
      expect(screen.getByText("z-checkout")).toBeInTheDocument();
      expect(screen.queryByText("a-inventory")).not.toBeInTheDocument();
    }
    fireEvent.click(
      screen.getByRole("button", { name: "Clear service search" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Title" }));
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("a-inventory");
  });

  it("leads with the title (no ID column) and copies the ID from the row menu", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<ServiceCatalog initialServices={[service]} loadError={null} />);
    expect(screen.queryByRole("columnheader", { name: /Service ID/ })).toBeNull();
    expect(screen.getAllByRole("columnheader")[0]).toHaveTextContent("Title");
    expect(screen.getByText("The parts of your product, so incidents show what is affected")).toBeInTheDocument();
    const trigger = screen.getAllByRole("button").find((b) => b.getAttribute("aria-haspopup") === "menu" && b.closest("tr"))!;
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy ID" }));
    expect(writeText).toHaveBeenCalledWith(service.id);
  });

  it("says what services are and who can add one without the button", () => {
    render(<ServiceCatalog initialServices={[]} loadError={null} />);
    expect(screen.getByText(/Services are the parts of your product/)).toBeInTheDocument();
    expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add service" })).not.toBeInTheDocument();
  });

  it("defaults to read-only controls", () => {
    render(<ServiceCatalog initialServices={[service]} loadError={null} />);
    expect(
      screen.queryByRole("button", { name: "Add service" }),
    ).not.toBeInTheDocument();
  });

  it("allows authorized creation", () => {
    render(
      <ServiceCatalog
        initialServices={[]}
        loadError={null}
        permissions={{ canCreate: true, canUpdate: true, canArchive: false }}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Add service" }),
    ).toBeInTheDocument();
  });

  it("opens the Add service form from ?create=true for a permitted user", async () => {
    mockSearch = "create=true";
    render(
      <ServiceCatalog
        initialServices={[service]}
        loadError={null}
        permissions={{ canCreate: true, canUpdate: true, canArchive: false }}
      />,
    );
    expect(await screen.findByTestId("service-form")).toBeInTheDocument();
  });

  it("drops ?create=true on close, keeping other params, and reopens on the next deep link", async () => {
    mockSearch = "view=map&create=true";
    mockReplace.mockImplementation(() => { mockSearch = "view=map"; });
    const props = { initialServices: [service], loadError: null, permissions: { canCreate: true, canUpdate: true, canArchive: false } };
    const { rerender } = render(<ServiceCatalog {...props} />);
    fireEvent.click(await screen.findByTestId("service-form"));
    await waitFor(() => expect(screen.queryByTestId("service-form")).not.toBeInTheDocument());
    expect(mockReplace).toHaveBeenCalledWith(expect.stringMatching(/\?view=map$/), { scroll: false });

    mockSearch = "create=true";
    rerender(<ServiceCatalog {...props} />);
    expect(await screen.findByTestId("service-form")).toBeInTheDocument();
  });

  it("ignores ?create=true when the user cannot create services", () => {
    mockSearch = "create=true";
    render(<ServiceCatalog initialServices={[service]} loadError={null} />);
    expect(screen.queryByTestId("service-form")).not.toBeInTheDocument();
  });

  it("opens the service detail page from pointer and keyboard row selection", async () => {
    render(<ServiceCatalog initialServices={[service]} loadError={null} />);

    const serviceName = await screen.findByText("checkout-api");
    const row = serviceName.closest("tr")!;
    expect(row).not.toHaveClass("h-[72px]");
    fireEvent.click(row);

    expect(mockPush).toHaveBeenCalledWith(`/services/${service.id}`);

    mockPush.mockClear();
    fireEvent.keyDown(row, { key: "Enter" });

    expect(mockPush).toHaveBeenCalledWith(`/services/${service.id}`);
  });
});
