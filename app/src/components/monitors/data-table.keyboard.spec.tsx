import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { DataTable } from "./data-table";
import { columns } from "./columns";
import { statusPageColumns } from "./status-page-columns";

const mockPush = jest.fn();
const onRowClick = jest.fn();
let mockRole = "project_editor";
jest.mock("next/navigation", () => ({
  usePathname: () => "/", useRouter: () => ({ push: mockPush, refresh: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { userRole: mockRole } }) }));
jest.mock("@/actions/delete-monitor", () => ({ deleteMonitor: jest.fn() }));

const client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const monitors = [
  { id: "m1", name: "Checkout API", type: "http_request", status: "up", target: "https://example.com", url: "https://example.com", frequencyMinutes: 5, createdAt: "2026-12-01T00:00:00Z" },
  { id: "m2", name: "Login page", type: "website", status: "down", target: "https://example.org", url: "https://example.org", frequencyMinutes: 5, createdAt: "2026-12-01T00:00:00Z" },
];
afterEach(() => { mockRole = "project_editor"; jest.clearAllMocks(); });

const show = async (cols: unknown) => {
  render(<DataTable columns={cols as never} data={monitors as never} onRowClick={onRowClick} hideToolbar />, { wrapper });
  await act(async () => {});
  return screen.getByText("Checkout API").closest("tr")!;
};
const openMenu = (row: HTMLElement) => fireEvent.keyDown(within(row).getByRole("button", { name: /menu|actions/i }), { key: "Enter" });

it.each([["monitors list", columns], ["status page overview", statusPageColumns]])("opens a monitor from the keyboard in the %s", async (_name, cols) => {
  const row = await show(cols);
  const named = within(row).queryByRole("link", { name: /Checkout API/ }) ?? within(row).queryByRole("button", { name: /^(Open|View)? ?Checkout API/ });
  let view: HTMLElement | null = null;
  if (cols === columns) {
    openMenu(row);
    view = screen.queryByRole("menuitem", { name: /view|open/i });
    expect(screen.getByRole("menuitem", { name: "Edit" })).toBeInTheDocument(); // the menu did open
  }
  expect(row.tabIndex === 0 || named !== null || view !== null).toBe(true);
});

it("gives the row menus different names", async () => {
  await show(columns);
  const names = screen.getAllByRole("button", { name: /menu|actions/i }).map((button) => button.getAttribute("aria-label") ?? button.textContent);
  expect(names).toHaveLength(2);
  expect(new Set(names).size).toBe(2);
});

it("tells a viewer on the keyboard why Edit is off", async () => {
  mockRole = "project_viewer";
  openMenu(await show(columns));
  const edit = await screen.findByRole("menuitem", { name: /Edit/ });
  // A `disabled` item is skipped by the arrow keys, and its tooltip hangs on a div nobody can focus.
  expect(edit).not.toHaveAttribute("data-disabled");
});

it("does nothing, and does not open the row, when a viewer picks Edit", async () => {
  mockRole = "project_viewer";
  openMenu(await show(columns));
  const edit = await screen.findByRole("menuitem", { name: /Edit/ });
  fireEvent.keyDown(edit, { key: "Enter" });
  fireEvent.click(edit);
  expect(mockPush).not.toHaveBeenCalled();
  expect(onRowClick).not.toHaveBeenCalled();
  expect(edit).toBeInTheDocument();
});

it("opens the row on Enter or Space on the row itself only", async () => {
  const row = await show(columns);
  fireEvent.keyDown(within(row).getByRole("button", { name: /actions/i }), { key: "Enter" });
  expect(onRowClick).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: "Enter" });
  fireEvent.keyDown(row, { key: " " });
  expect(onRowClick).toHaveBeenCalledTimes(2);
});
