import { fireEvent, render, screen } from "@testing-library/react";
import MonitorsList from "./monitors-list";
import { AccessPausedProvider } from "@/components/subscription-guard";

const useMonitorsMock = jest.fn();
jest.mock("@/hooks/use-monitors", () => ({ useMonitors: () => useMonitorsMock() }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }), useSearchParams: () => new URLSearchParams() }));
let mockRole = "project_editor";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { userRole: mockRole } }) }));
jest.mock("./columns", () => ({ columns: [] }));
jest.mock("./data-table", () => ({ DataTable: () => <div data-testid="table" /> }));

const base = { monitors: [], isLoading: false, isRestoring: false, error: null, refetch: jest.fn(), invalidate: jest.fn() };
afterEach(() => { mockRole = "project_editor"; });

it("shows an error with Retry instead of an empty table when the load fails", () => {
  const refetch = jest.fn();
  useMonitorsMock.mockReturnValue({ ...base, error: new Error("boom"), refetch });
  render(<MonitorsList />);
  expect(screen.getByRole("alert")).toHaveTextContent("boom");
  expect(screen.queryByTestId("table")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalled();
});

it("notes the 200-row cap when it is hit", () => {
  const monitors = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}` }));
  useMonitorsMock.mockReturnValue({ ...base, monitors });
  render(<MonitorsList />);
  expect(screen.getByRole("status")).toHaveTextContent("Showing the latest 200");
});

it("shows a first-run empty state and hides the header create action", () => {
  useMonitorsMock.mockReturnValue(base);
  render(<MonitorsList />);
  expect(screen.getByText("No monitors yet")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Create monitor" })).toHaveLength(1);
  expect(screen.queryByTestId("table")).toBeNull();
});

it("tells a viewer who can create instead of offering the button", () => {
  mockRole = "project_viewer";
  useMonitorsMock.mockReturnValue(base);
  render(<MonitorsList />);
  expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Create monitor" })).not.toBeInTheDocument();
});

it("keeps cached monitors and the create action when a refresh fails, with a retry notice", () => {
  const refetch = jest.fn();
  useMonitorsMock.mockReturnValue({ ...base, monitors: [{ id: "m1" }], error: new Error("boom"), refetch });
  render(<MonitorsList />);
  expect(screen.getByTestId("table")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create monitor" })).toBeInTheDocument();
  expect(screen.getByTestId("monitors-refresh-error")).toHaveTextContent("Could not refresh monitors");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalled();
});

it.each([[null, true], ["trial" as const, false], ["billing" as const, false]])("offers Create monitor when access paused is %s: %s", (paused, enabled) => {
  useMonitorsMock.mockReturnValue({ ...base, monitors: [{ id: "m1" }] });
  render(<AccessPausedProvider value={paused}><MonitorsList /></AccessPausedProvider>);
  const button = screen.getByRole("button", { name: "Create monitor" }) as HTMLButtonElement;
  expect(!button.disabled).toBe(enabled);
});
