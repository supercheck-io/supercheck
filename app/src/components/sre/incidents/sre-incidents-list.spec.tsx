import { fireEvent, render, screen, within } from "@testing-library/react";

import type { SreIncidentListItem } from "@/actions/sre-incidents";

import { NewIncidentAction } from "./new-incident-action";
import { SreIncidentsList, formatAge, matchesQuickFilter } from "./sre-incidents-list";
import { formatTimestamp } from "@/lib/date-utils";

const mockIsMobile = jest.fn(() => false);
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile() }));

// Radix/cmdk use browser layout APIs that jsdom does not provide.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = jest.fn();
});

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: jest.fn(),
  }),
  usePathname: () => "/incidents",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
const mockReplace = jest.fn();
jest.mock("@/components/sre/incidents/declare-incident-dialog", () => ({
  DeclareIncidentDialog: ({ open, onOpenChange, defaults }: { open: boolean; onOpenChange: (open: boolean) => void; defaults?: { monitorId?: string } }) =>
    open ? <div role="dialog" data-monitor={defaults?.monitorId ?? ""}><button data-testid="close-dialog" onClick={() => onOpenChange(false)} /></div> : null,
}));

jest.mock("@/actions/sre-incidents", () => ({
  createManualSreIncident: jest.fn(),
}));

jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    invalidateQueries: jest.fn().mockResolvedValue(undefined),
  }),
}));

let mockRole = "project_editor";
let mockProjectLoading = false;
let mockProjectError: string | null = null;
jest.mock("@/hooks/use-project-context", () => ({
  useOpenedProjectId: () => "p1",
  useProjectContext: () => ({
    projectId: "project-1",
    currentProject: { userRole: mockRole },
    loading: mockProjectLoading,
    error: mockProjectError,
  }),
}));

function incidentFixture(
  index: number,
  overrides: Partial<SreIncidentListItem> = {},
): SreIncidentListItem {
  return {
    id: `018f0000-0000-7000-8000-${String(index).padStart(12, "0")}`,
    incidentNumber: index,
    title: `Checkout incident ${index}`,
    severity: index % 2 === 0 ? "sev2" : "sev3",
    status: index % 2 === 0 ? "investigating" : "triggered",
    primaryServiceId:
      index % 2 === 0
        ? `018f0000-0000-7000-8001-${String(index).padStart(12, "0")}`
        : null,
    primaryServiceName: index % 2 === 0 ? "checkout-api" : null,
    assigneeUserId: null,
    assigneeName: null,
    assigneeImage: null,
    acknowledgedAt: null,
    alertCount: index,
    lastAlertAt: null,
    evidenceCount: index + 1,
    investigationCount: index % 2 === 0 ? 1 : 0,
    latestInvestigationStatus: index % 2 === 0 ? "completed" : null,
    latestInvestigationCompletedAt:
      index % 2 === 0
        ? new Date(
            `2026-07-03T${String(index % 24).padStart(2, "0")}:30:00.000Z`,
          )
        : null,
    latestInvestigationCreatedAt:
      index % 2 === 0
        ? new Date(
            `2026-07-03T${String(index % 24).padStart(2, "0")}:10:00.000Z`,
          )
        : null,
    createdAt: new Date(
      `2026-07-02T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    ),
    updatedAt: new Date(
      `2026-07-03T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    ),
    resolvedAt: null,
    ...overrides,
  };
}

describe("SreIncidentsList", () => {
  afterEach(() => {
    mockRole = "project_editor";
    mockProjectLoading = false;
    mockProjectError = null;
  });

  it("shows the incident number in its own column and no per-row evidence summary", () => {
    render(<SreIncidentsList incidents={[incidentFixture(7)]} loadError={null} />);
    expect(screen.getByRole("columnheader", { name: /^#$/ })).toBeInTheDocument();
    const row = screen.getByRole("row", { name: /Checkout incident 7/ });
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent(/^#7$/);
    expect(cells[1]).toHaveTextContent(/^Checkout incident 7$/);
    expect(within(row).queryByText(/evidence item/)).not.toBeInTheDocument();
  });

  it("keeps only identifying columns on a phone and hides the firing count on wide screens", () => {
    const { unmount } = render(<SreIncidentsList incidents={[incidentFixture(7)]} loadError={null} />);
    expect(screen.queryByRole("columnheader", { name: /Alerts/ })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /Service/ })).toBeInTheDocument();
    unmount();
    mockIsMobile.mockReturnValue(true);
    render(<SreIncidentsList incidents={[incidentFixture(7)]} loadError={null} />);
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent?.trim())).toEqual(["Title", "Severity", "Status"]);
    mockIsMobile.mockReturnValue(false);
  });

  it("sorts Age by the time open that it shows, not by the creation date", () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString() as never;
    render(
      <SreIncidentsList
        incidents={[
          incidentFixture(1, { createdAt: ago(100), resolvedAt: ago(99), status: "resolved" }),
          incidentFixture(2, { createdAt: ago(5), resolvedAt: null }),
          incidentFixture(3, { createdAt: ago(20), resolvedAt: ago(10), status: "resolved" }),
        ]}
        loadError={null}
      />,
    );
    const ages = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0].textContent);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.click(screen.getByRole("button", { name: /^Age$/ }));
    expect([["#1", "#2", "#3"], ["#3", "#2", "#1"]]).toContainEqual(ages());
  });

  it("sorts by incident number from the # header", () => {
    render(
      <SreIncidentsList
        incidents={[incidentFixture(2), incidentFixture(3), incidentFixture(1)]}
        loadError={null}
      />,
    );
    const firstNumber = () =>
      within(screen.getAllByRole("row")[1]).getAllByRole("cell")[0].textContent;
    const header = screen.getByRole("button", { name: /^#$/ });
    fireEvent.click(header);
    expect(firstNumber()).toBe("#1");
    fireEvent.click(header);
    expect(firstNumber()).toBe("#3");
  });

  it("disables creation while permissions load and enables it when they resolve", () => {
    mockRole = "";
    mockProjectLoading = true;
    const { rerender } = render(
      <NewIncidentAction />,
    );
    const button = screen.getByRole("button", { name: /declare incident/i });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    mockRole = "project_editor";
    mockProjectLoading = false;
    rerender(<NewIncidentAction />);
    expect(screen.getByRole("button", { name: /declare incident/i })).toBeEnabled();
  });

  it("explains permission failures and keeps creation unavailable", () => {
    mockProjectError = "Project fetch failed";
    render(<NewIncidentAction />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Permissions unavailable",
    );
    expect(
      screen.queryByRole("button", { name: /declare incident/i }),
    ).not.toBeInTheDocument();
  });

  it("hides creation from viewers", () => {
    mockRole = "project_viewer";
    render(<NewIncidentAction />);
    expect(
      screen.queryByRole("button", { name: /declare incident/i }),
    ).not.toBeInTheDocument();
  });
  it("opens the dialog from ?new=1 and removes the parameter when it closes", () => {
    window.history.replaceState(null, "", "/incidents?new=1&scope=all");
    render(<NewIncidentAction />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("close-dialog"));
    expect(mockReplace).toHaveBeenCalledWith("/incidents?scope=all", { scroll: false });
    window.history.replaceState(null, "", "/");
  });

  it("renders a prefilled Declare incident action on detail pages, and nothing for viewers", () => {
    const { unmount } = render(<NewIncidentAction variant="detail" defaults={{ monitorId: "m-1" }} />);
    fireEvent.click(screen.getByRole("button", { name: /declare incident/i }));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-monitor", "m-1");
    unmount();
    mockRole = "project_viewer";
    const { container } = render(<NewIncidentAction variant="detail" />);
    expect(container).toBeEmptyDOMElement();
  });


  it("defaults to Active and switches between quick filters", () => {
    render(
      <SreIncidentsList
        currentUserId="me"
        incidents={[
          incidentFixture(1, { assigneeUserId: "me", assigneeName: "Ada Lovelace" }),
          incidentFixture(2, { assigneeUserId: "other", assigneeName: "Grace Hopper" }),
          incidentFixture(3),
          incidentFixture(4, { status: "resolved", assigneeUserId: "me", assigneeName: "Ada Lovelace" }),
        ]}
        loadError={null}
      />,
    );
    const group = screen.getByRole("group", { name: "Quick filters" });
    expect(within(group).getByRole("button", { name: "Active" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Total 3 incidents")).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("button", { name: "Assigned to me" }));
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Checkout incident 1")).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("button", { name: "Unassigned" }));
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Checkout incident 3")).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("button", { name: "All" }));
    expect(screen.getByText("Total 4 incidents")).toBeInTheDocument();
  });

  it("searches and sorts by the status the badge shows", () => {
    render(
      <SreIncidentsList
        incidents={[
          incidentFixture(1, { status: "verifying" }),
          incidentFixture(3, { status: "triggered", acknowledgedAt: new Date("2026-07-02T00:05:00.000Z") }),
          incidentFixture(5, { status: "identified" }),
        ]}
        loadError={null}
      />,
    );
    const firstTitle = () => within(screen.getAllByRole("row")[1]).getAllByRole("cell")[1].textContent;
    const statusHeader = screen.getAllByRole("columnheader").find((cell) => cell.textContent?.trim() === "Status");
    fireEvent.click(within(statusHeader!).getAllByRole("button")[0]);
    expect(firstTitle()).toContain("Checkout incident 3");
    fireEvent.change(screen.getByPlaceholderText(/Search/), { target: { value: "monitoring" } });
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Checkout incident 1")).toBeInTheDocument();
  });

  it("shows loading, not an empty result, while the resolved scope loads", () => {
    render(<SreIncidentsList incidents={[]} loadError={null} hasIncidents loadingScope />);
    expect(screen.getByText("Loading data...")).toBeInTheDocument();
    expect(screen.queryByText("No incidents match the current filters.")).not.toBeInTheDocument();
  });

  it("offers a retry on a failed load", () => {
    const onRetry = jest.fn();
    const { rerender } = render(
      <SreIncidentsList incidents={[]} loadError="Network down" onRetry={onRetry} />,
    );
    expect(screen.getByText("Incidents unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<SreIncidentsList incidents={[]} loadError="Network down" onRetry={onRetry} retrying />);
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();
  });

  it("explains an empty filtered result", () => {
    render(<SreIncidentsList incidents={[incidentFixture(1)]} loadError={null} />);
    fireEvent.change(screen.getByPlaceholderText(/Search/), { target: { value: "zzz-no-match" } });
    expect(screen.getByText("No incidents match the current filters.")).toBeInTheDocument();
  });

  it("says that nothing is open when no filter is set, and leads to all incidents", () => {
    const onScopeChange = jest.fn();
    render(<SreIncidentsList incidents={[]} loadError={null} hasIncidents onScopeChange={onScopeChange} />);
    expect(screen.getByText(/No open incidents/)).toBeInTheDocument();
    expect(screen.queryByText("No incidents match the current filters.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all incidents" }));
    expect(onScopeChange).toHaveBeenLastCalledWith("all");
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the filter text for a quick filter, also when nothing is open", () => {
    render(<SreIncidentsList incidents={[]} loadError={null} hasIncidents />);
    fireEvent.click(screen.getByRole("button", { name: "Unassigned" }));
    expect(screen.getByText("No incidents match the current filters.")).toBeInTheDocument();
    expect(screen.queryByText(/No open incidents/)).not.toBeInTheDocument();
  });

  it("lets the Status facet reach resolved incidents without switching quick filters", () => {
    render(
      <SreIncidentsList
        incidents={[incidentFixture(1), incidentFixture(3, { status: "resolved" })]}
        loadError={null}
      />,
    );
    fireEvent.click(within(screen.getByTestId("incident-toolbar")).getByRole("button", { name: /Status/ }));
    fireEvent.click(screen.getByRole("option", { name: "Resolved" }));
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Checkout incident 3")).toBeInTheDocument();
    // The Active chip no longer claims to be the view once a status is picked.
    const group = screen.getByRole("group", { name: "Quick filters" });
    expect(within(group).getByRole("button", { name: "Active" })).toHaveAttribute("aria-pressed", "false");
    expect(within(group).getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  });

  it("links incident titles and opens the row on a click outside the link", () => {
    mockPush.mockClear();
    render(<SreIncidentsList incidents={[incidentFixture(1)]} loadError={null} />);
    const link = screen.getByRole("link", { name: "Checkout incident 1" });
    expect(link).toHaveAttribute("href", expect.stringMatching(/^\/incidents\//));
    fireEvent.click(link);
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(link.closest("tr")!.querySelector("td")!);
    expect(mockPush).toHaveBeenCalledWith(link.getAttribute("href"));
  });

  it("starts sorted by Updated, newest first, and announces it", () => {
    render(<SreIncidentsList incidents={[incidentFixture(1), incidentFixture(2)]} loadError={null} />);
    const updated = screen.getByRole("columnheader", { name: /Updated/ });
    expect(updated).toHaveAttribute("aria-sort", "descending");
    // The shared header cycles descending, then unsorted, then ascending.
    fireEvent.click(within(updated).getByRole("button"));
    expect(updated).toHaveAttribute("aria-sort", "none");
  });

  it("announces the active sort on its column header", () => {
    render(<SreIncidentsList incidents={[incidentFixture(1), incidentFixture(2)]} loadError={null} />);
    const age = screen.getByRole("columnheader", { name: /Age/ });
    expect(age).toHaveAttribute("aria-sort", "none");
    fireEvent.click(within(age).getByRole("button"));
    expect(age).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(within(age).getByRole("button"));
    expect(age).toHaveAttribute("aria-sort", "descending");
  });

  it("shows assignee and AI state columns", () => {
    render(
      <SreIncidentsList
        incidents={[incidentFixture(2, { assigneeUserId: "u1", assigneeName: "Ada Lovelace" }), incidentFixture(3)]}
        loadError={null}
      />,
    );
    expect(screen.getByRole("columnheader", { name: /Assignee/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /Age/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /AI/ })).toBeInTheDocument();
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("Unassigned", { selector: "span" })).toBeInTheDocument();
  });

  it("matches quick filters by assignee and ignores resolved incidents outside All", () => {
    expect(matchesQuickFilter({ status: "resolved", assigneeUserId: null }, "unassigned", "me")).toBe(false);
    // With a Status filter, "Unassigned" and "Assigned to me" can reach resolved incidents.
    expect(matchesQuickFilter({ status: "resolved", assigneeUserId: null }, "unassigned", "me", true)).toBe(true);
    expect(matchesQuickFilter({ status: "resolved", assigneeUserId: "me" }, "mine", "me", true)).toBe(true);
    expect(matchesQuickFilter({ status: "resolved", assigneeUserId: null }, "active", "me", true)).toBe(false);
    expect(matchesQuickFilter({ status: "resolved", assigneeUserId: null }, "all", "me")).toBe(true);
    expect(matchesQuickFilter({ status: "triggered", assigneeUserId: "me" }, "mine", null)).toBe(false);
  });

  it("formats compact ages", () => {
    const from = new Date("2026-07-01T00:00:00Z");
    expect(formatAge(from, new Date("2026-07-01T00:05:00Z"))).toBe("5m");
    expect(formatAge(from, new Date("2026-07-01T03:00:00Z"))).toBe("3h");
    expect(formatAge(from, new Date("2026-07-04T00:00:00Z"))).toBe("3d");
  });

  it("shows the empty state with setup links when there are no incidents", () => {
    render(<SreIncidentsList incidents={[]} loadError={null} />);
    expect(screen.getByTestId("incidents-first-run")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set up alerts" })).toHaveAttribute("href", "/notifications");
    expect(screen.getByRole("heading", { name: "No incidents" })).toBeInTheDocument();
  });

  it("tells a viewer who can declare instead of offering Set up alerts", () => {
    mockRole = "project_viewer";
    render(<SreIncidentsList incidents={[]} loadError={null} />);
    expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Set up alerts" })).not.toBeInTheDocument();
  });

  it("keeps the table (not the first-run checklist) when only resolved incidents exist", () => {
    render(<SreIncidentsList incidents={[]} hasIncidents loadError={null} />);
    expect(screen.queryByTestId("incidents-first-run")).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Quick filters" })).toBeInTheDocument();
  });

  it("combines faceted selections, retains active-by-default, and clears filters", () => {
    render(
      <SreIncidentsList
        incidents={[
          incidentFixture(1),
          incidentFixture(2),
          incidentFixture(3, { status: "resolved" }),
        ]}
        loadError={null}
      />,
    );
    expect(screen.getByText("Total 2 incidents")).toBeInTheDocument();
    fireEvent.click(
      within(screen.getByTestId("incident-toolbar")).getByRole(
        "button",
        { name: "Severity" },
      ),
    );
    fireEvent.click(screen.getByRole("option", { name: "SEV2" }));
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "SEV3" }));
    expect(screen.getByText("Total 2 incidents")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Clear filters" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(
      within(screen.getByTestId("incident-toolbar")).getByRole(
        "button",
        { name: "Service" },
      ),
    );
    fireEvent.click(screen.getByRole("option", { name: "No service linked" }));
    expect(screen.getByText("Checkout incident 1")).toBeInTheDocument();
    expect(
      screen.queryByText("Checkout incident 2"),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(
      within(screen.getByTestId("incident-toolbar")).getByRole(
        "button",
        { name: /Status/ },
      ),
    );
    fireEvent.click(screen.getByRole("option", { name: "Resolved" }));
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Checkout incident 3")).toBeInTheDocument();
  });

  it("resets pagination when a facet changes", () => {
    render(
      <SreIncidentsList
        incidents={Array.from({ length: 13 }, (_, index) =>
          incidentFixture(index + 1),
        )}
        loadError={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
    fireEvent.click(
      within(screen.getByTestId("incident-toolbar")).getByRole(
        "button",
        { name: "Severity" },
      ),
    );
    fireEvent.click(screen.getByRole("option", { name: "SEV2" }));
    expect(screen.getByText("Page 1 of 1")).toBeInTheDocument();
    expect(screen.getByText("Total 6 incidents")).toBeInTheDocument();
  });

  it("renders a compact sortable incident table with filters and pagination", () => {
    const incidents = [
      ...Array.from({ length: 13 }, (_, index) => incidentFixture(index + 1)),
      incidentFixture(14, { status: "resolved" }),
    ];

    render(<SreIncidentsList incidents={incidents} loadError={null} />);

    expect(screen.getByText("Total 13 incidents")).toBeInTheDocument();
    expect(
      screen.queryByText("Checkout incident 14"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Rows per page")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();

    const toolbar = screen.getByTestId("incident-toolbar");
    expect(
      within(toolbar).getByPlaceholderText("Search incidents..."),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByRole("button", { name: "Severity" }),
    ).toHaveClass("border-dashed");
    expect(
      within(toolbar).getByRole("button", { name: "Service" }),
    ).toHaveClass("border-dashed");
    expect(
      within(toolbar).getByRole("button", { name: /Status/ }),
    ).toHaveClass("border-dashed");

    const table = screen.getByRole("table");
    expect(
      within(table).getByRole("columnheader", { name: /^#$/ }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("columnheader", { name: /^Title$/ }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("columnheader", { name: /^AI$/ }),
    ).toBeInTheDocument();
    expect(
      within(table).queryByRole("columnheader", { name: /Evidence/ }),
    ).not.toBeInTheDocument();
    expect(within(table).getAllByRole("row")).toHaveLength(11);
    expect(within(table).getAllByRole("row")[1]).not.toHaveClass("h-[72px]");

    fireEvent.change(screen.getByPlaceholderText("Search incidents..."), {
      target: { value: "Checkout incident 13" },
    });

    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Checkout incident 13")).toBeInTheDocument();
    expect(
      screen.queryByText("Checkout incident 12"),
    ).not.toBeInTheDocument();
  });
});

describe("SreIncidentsList display-status facet", () => {
  const pick = (label: string) => {
    fireEvent.click(within(screen.getByTestId("incident-toolbar")).getByRole("button", { name: /Status/ }));
    fireEvent.click(screen.getByRole("option", { name: label }));
  };
  const incidents = [
    incidentFixture(1, { status: "triggered", title: "Fresh" }),
    incidentFixture(3, { status: "triggered", acknowledgedAt: new Date("2026-07-03T01:00:00Z"), title: "Acked" }),
    incidentFixture(5, { status: "investigating", title: "Looking" }),
    incidentFixture(7, { status: "identified", title: "Known" }),
    incidentFixture(9, { status: "recommendations_ready", title: "Ready" }),
    incidentFixture(11, { status: "user_applying_fix", title: "Applying" }),
    incidentFixture(13, { status: "verifying", title: "Watching" }),
  ];

  it("maps Acknowledged to triggered incidents with acknowledgedAt", () => {
    render(<SreIncidentsList incidents={incidents} loadError={null} />);
    pick("Acknowledged");
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Acked")).toBeInTheDocument();
  });

  it("keeps unacknowledged triggered incidents under Triggered only", () => {
    render(<SreIncidentsList incidents={incidents} loadError={null} />);
    pick("Triggered");
    expect(screen.getByText("Total 1 incident")).toBeInTheDocument();
    expect(screen.getByText("Fresh")).toBeInTheDocument();
  });

  it("maps Fixing to identified, recommendations_ready and user_applying_fix", () => {
    render(<SreIncidentsList incidents={incidents} loadError={null} />);
    pick("Fixing");
    expect(screen.getByText("Total 3 incidents")).toBeInTheDocument();
    for (const title of ["Known", "Ready", "Applying"]) expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByText("Looking")).not.toBeInTheDocument();
  });
});

describe("SreIncidentsList absolute times", () => {
  it("puts the full timestamp with the zone in the Age tooltip", () => {
    const incident = incidentFixture(1);
    render(<SreIncidentsList incidents={[incident]} loadError={null} />);
    expect(screen.getByTitle(formatTimestamp(incident.createdAt))).toBeInTheDocument();
  });
});
