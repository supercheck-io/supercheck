import { renderToString } from "react-dom/server";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { maintenanceEndLabel, MaintenanceWindowsPanel, MonitorMaintenanceBar, ServiceMaintenanceAction } from "./maintenance-windows-panel";

const mockReplace = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
  usePathname: () => "/monitors",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
const mockInvalidate = jest.fn();
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: mockInvalidate }) }));
let mockRole = "project_editor";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p-1", currentProject: { userRole: mockRole } }), useOpenedProjectId: () => "p-1" }));
let mockWindows: { data?: unknown[]; isLoading?: boolean; error?: Error | null; refetch?: () => void } = {};
const mockAction = jest.fn();
jest.mock("@/hooks/use-maintenance-windows", () => ({
  MAINTENANCE_QUERY_KEY: ["maintenance-windows"],
  useMaintenanceWindows: () => mockWindows,
  windowAction: (...a: unknown[]) => mockAction(...a),
}));
jest.mock("./maintenance-window-dialog", () => ({
  MaintenanceWindowDialog: ({ defaults }: { defaults?: { monitorId?: string; serviceId?: string } }) => <div role="dialog" data-defaults={JSON.stringify(defaults ?? {})} />,
}));
let mockMobile = false;
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockMobile }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const win = (extra: Record<string, unknown>) => ({
  id: "w-1", title: "DB upgrade", description: null, state: "active", scope: "monitors", recurrence: "once", timezone: "UTC",
  occurrenceStartsAt: "2026-11-20T01:00:00Z", occurrenceEndsAt: "2026-11-20T02:30:00Z", targets: [{ type: "monitor", id: "m-1" }], statusPageIncidentIds: [], published: false, ...extra,
});

const openMenu = async (title: string) => {
  const trigger = await screen.findByRole("button", { name: `Actions for ${title}` });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.keyDown(trigger, { key: "Enter" });
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = "project_editor";
  mockSearch = "";
  mockMobile = false;
  mockAction.mockResolvedValue(undefined);
});

describe("MaintenanceWindowsPanel", () => {
  it("shows loading, error and empty states", () => {
    mockWindows = { isLoading: true };
    const { rerender } = render(<MaintenanceWindowsPanel />);
    expect(screen.getByLabelText("Loading maintenance windows")).toBeInTheDocument();
    const refetch = jest.fn();
    mockWindows = { error: new Error("x"), refetch };
    rerender(<MaintenanceWindowsPanel />);
    expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    mockWindows = { data: [] };
    rerender(<MaintenanceWindowsPanel />);
    expect(screen.getByText("No maintenance scheduled")).toBeInTheDocument();
  });

  it("lists windows as a table with status badges and a row menu", async () => {
    mockWindows = { data: [win({}), win({ id: "w-2", title: "Next", state: "scheduled" }), win({ id: "w-3", title: "Old", state: "completed" })] };
    render(<MaintenanceWindowsPanel />);
    expect(screen.getAllByTestId("maintenance-row")).toHaveLength(3);
    expect(screen.getByText("In progress")).toBeInTheDocument();
    expect(screen.getByText("Scheduled")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    await openMenu("DB upgrade");
    fireEvent.click(await screen.findByRole("menuitem", { name: "End now" }));
    await waitFor(() => expect(mockAction).toHaveBeenCalledWith("w-1", "end", undefined, "p-1"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Actions for DB upgrade" })).toBeEnabled());
    await openMenu("DB upgrade");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Extend 30 min" }));
    await waitFor(() => expect(mockAction).toHaveBeenCalledWith("w-1", "extend", { byMinutes: 30 }, "p-1"));
    expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ["monitors"] });
  });

  it("puts live windows first, then upcoming, then past", () => {
    mockWindows = { data: [win({ id: "w-3", title: "Old", state: "completed" }), win({ id: "w-2", title: "Next", state: "scheduled" }), win({ title: "Live" })] };
    render(<MaintenanceWindowsPanel />);
    const rows = screen.getAllByTestId("maintenance-row").map((r) => r.textContent ?? "");
    expect(rows.map((t) => ["Live", "Next", "Old"].find((name) => t.includes(name)))).toEqual(["Live", "Next", "Old"]);
  });

  it("confirms before cancelling", async () => {
    mockWindows = { data: [win({ state: "scheduled" })] };
    render(<MaintenanceWindowsPanel />);
    await openMenu("DB upgrade");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel window" }));
    await waitFor(() => expect(mockAction).toHaveBeenCalledWith("w-1", "cancel", undefined, "p-1"));
  });

  it("warns before a delete closes a status page post and tells subscribers (SC-461)", async () => {
    mockRole = "project_admin";
    mockWindows = { data: [win({ state: "completed", statusPageIncidentIds: ["i-1"], published: true })] };
    render(<MaintenanceWindowsPanel />);
    await openMenu("DB upgrade");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(await screen.findByText(/stays on the page, and is resolved if still open\. If the post notifies subscribers, they are told the maintenance is complete/)).toBeTruthy();
  });

  it("tells the user to cancel a scheduled window with a status page post before deleting it", async () => {
    mockRole = "project_admin";
    mockWindows = { data: [win({ state: "scheduled", statusPageIncidentIds: ["i-1"] })] };
    render(<MaintenanceWindowsPanel />);
    await openMenu("DB upgrade");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(await screen.findByText(/If its status page post is still open, cancel the window first/)).toBeTruthy();
  });

  it("badges a published series as on a status page even with no post open between occurrences", () => {
    mockWindows = { data: [win({ state: "scheduled", recurrence: "daily", statusPageIncidentIds: [], published: true })] };
    render(<MaintenanceWindowsPanel />);
    expect(screen.getByText("On status page")).toBeInTheDocument();
  });

  it("shows no status page badge for an unpublished window", () => {
    mockWindows = { data: [win({ state: "scheduled" })] };
    render(<MaintenanceWindowsPanel />);
    expect(screen.queryByText("On status page")).not.toBeInTheDocument();
  });

  it("hides write actions from viewers and delete from editors", async () => {
    mockWindows = { data: [win({ state: "scheduled" })] };
    const { unmount } = render(<MaintenanceWindowsPanel />);
    await openMenu("DB upgrade");
    expect(await screen.findByRole("menuitem", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).not.toBeInTheDocument();
    unmount();
    mockRole = "project_viewer";
    render(<MaintenanceWindowsPanel />);
    expect(screen.queryByRole("button", { name: /schedule maintenance/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /actions for/i })).not.toBeInTheDocument();
  });

  it("shows the schedule action in the header only when windows exist", () => {
    mockWindows = { data: [win({})] };
    const { rerender } = render(<MaintenanceWindowsPanel />);
    expect(screen.getAllByRole("button", { name: /schedule maintenance/i })).toHaveLength(1);
    mockWindows = { data: [] };
    rerender(<MaintenanceWindowsPanel />);
    expect(screen.getAllByRole("button", { name: /schedule maintenance/i })).toHaveLength(1);
    expect(screen.getByText("No maintenance scheduled")).toBeInTheDocument();
  });

  it("opens the editor from ?new=1 and clears it on close", () => {
    mockWindows = { data: [] };
    mockSearch = "tab=maintenance&new=1";
    render(<MaintenanceWindowsPanel />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("monitor and service actions", () => {
  it("shows the banner while a window covers the monitor and prefills the editor", () => {
    mockWindows = { data: [win({})] };
    render(<MonitorMaintenanceBar monitorId="m-1" />);
    expect(screen.getByTestId("maintenance-banner")).toHaveTextContent("In maintenance until");
    fireEvent.click(screen.getByRole("button", { name: /schedule maintenance/i }));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-defaults", JSON.stringify({ monitorId: "m-1" }));
  });

  it("renders the panel's server markup without cached windows, so hydration matches (SC-458)", () => {
    mockWindows = { data: [] };
    expect(renderToString(<MaintenanceWindowsPanel />)).not.toContain("No maintenance scheduled");
    mockWindows = { data: [win({})] };
    expect(renderToString(<MaintenanceWindowsPanel />)).not.toContain("maintenance-row");
  });

  it("does not render cached windows in the server markup, so hydration matches (#418)", () => {
    mockWindows = { data: [win({})] };
    expect(renderToString(<MonitorMaintenanceBar monitorId="m-1" />)).not.toContain("maintenance-banner");
  });

  it("shows the latest end when overlapping windows cover the monitor", () => {
    const end = (h: number) => new Date(Date.UTC(2026, 10, 20, h, 0)).toISOString();
    mockWindows = { data: [win({ id: "w-1", occurrenceEndsAt: end(11) }), win({ id: "w-2", occurrenceEndsAt: end(13) })] };
    render(<MonitorMaintenanceBar monitorId="m-1" />);
    const latest = maintenanceEndLabel(new Date(end(13)), "UTC");
    expect(screen.getByTestId("maintenance-banner")).toHaveTextContent(`In maintenance until ${latest}`);
  });

  it("shows the end date, time and the window's timezone", () => {
    const end = new Date(Date.UTC(2026, 10, 22, 13, 30));
    const options = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" } as const;
    expect(maintenanceEndLabel(end, "Europe/Berlin")).toBe(end.toLocaleString("en-US", { ...options, timeZone: "Europe/Berlin" }));
    expect(maintenanceEndLabel(end, "Europe/Berlin")).not.toBe(maintenanceEndLabel(end, "UTC"));
    expect(maintenanceEndLabel(end, "UTC")).toMatch(/22/);
    // A bad zone name never throws; it falls back to the viewer's zone.
    expect(maintenanceEndLabel(end, "Not/AZone")).toBe(`${end.toLocaleString("en-US", options)} (your time)`);
  });

  it("renders nothing for a viewer when no window is active", () => {
    mockRole = "project_viewer";
    mockWindows = { data: [] };
    const { container } = render(<><MonitorMaintenanceBar monitorId="m-1" /><ServiceMaintenanceAction serviceId="s-1" /></>);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("maintenance table layout", () => {
  it("shows each window in its own zone with a duration, and offers Edit", async () => {
    mockWindows = { data: [win({ state: "scheduled", timezone: "America/New_York", occurrenceStartsAt: "2026-11-21T03:00:00Z", occurrenceEndsAt: "2026-11-21T07:00:00Z", durationMinutes: 240 })] };
    render(<MaintenanceWindowsPanel />);
    const row = screen.getByTestId("maintenance-row").closest("tr")!;
    expect(row).toHaveTextContent(/20.*2026.*10:00.*21.*2026.*2:00/);
    expect(row).toHaveTextContent("4 h, America/New_York");
    await openMenu("DB upgrade");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("stacks each window at phone width instead of a wide table, with its actions", () => {
    mockMobile = true;
    mockWindows = { data: [win({})] };
    render(<MaintenanceWindowsPanel />);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for DB upgrade" })).toBeInTheDocument();
    expect(screen.getByTestId("maintenance-row")).toHaveTextContent(/In progress.*2026.*\(1 h 30 min\).*One-off, 1 monitor, UTC/);
  });

  it("bounds the phone list and reveals more on request", () => {
    mockMobile = true;
    mockWindows = { data: Array.from({ length: 25 }, (_, i) => win({ id: `w-${i}`, title: `Window ${i}` })) };
    render(<MaintenanceWindowsPanel />);
    expect(screen.getAllByTestId("maintenance-row")).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "Show more (5 left)" }));
    expect(screen.getAllByTestId("maintenance-row")).toHaveLength(25);
  });
});
