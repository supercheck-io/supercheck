import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DataTableRowActions } from "./data-table-row-actions";

const push = jest.fn();
const refresh = jest.fn();
const mockDeleteJob = jest.fn();
const mockInvalidate = jest.fn();
let mockRole: string | null = "project_admin";
jest.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/actions/delete-job", () => ({ deleteJob: (id: string) => mockDeleteJob(id) }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: (...args: unknown[]) => mockInvalidate(...args) }));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: mockRole ? { userRole: mockRole } : null }),
}));
// Render the menu inline, as the Runs row-actions spec does.
jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children, onClick }: { children: React.ReactNode; onClick?: React.MouseEventHandler }) => (
    <div onClick={onClick}>{children}</div>
  ),
  DropdownMenuItem: require("react").forwardRef(
    (
      { children, onSelect: _onSelect, variant: _variant, ...rest }: Record<string, unknown> & { children: React.ReactNode },
      ref: React.Ref<HTMLButtonElement>,
    ) => (
      <button role="menuitem" ref={ref} {...rest}>
        {children}
      </button>
    ),
  ),
}));

const row = { original: { id: "job-1", name: "Nightly" } } as never;

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = "project_admin";
});

function confirmDelete() {
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
}

it("offers View details, Quick view, Edit and Delete in the row menu", () => {
  render(<DataTableRowActions row={row} />);
  expect(screen.getByRole("button", { name: "Open actions for Nightly" })).toBeInTheDocument();
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["View details", "Quick view", "Edit", "Delete"]);
});

it("opens the job page, the summary sheet and the editor without bubbling to the row", () => {
  const onRowClick = jest.fn();
  render(<div onClick={onRowClick}><DataTableRowActions row={row} /></div>);
  fireEvent.click(screen.getByRole("menuitem", { name: "View details" }));
  expect(push).toHaveBeenLastCalledWith("/jobs/job-1");
  fireEvent.click(screen.getByRole("menuitem", { name: "Quick view" }));
  expect(push).toHaveBeenLastCalledWith("/jobs?job=job-1", { scroll: false });
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
  expect(push).toHaveBeenLastCalledWith("/jobs/edit/job-1");
  expect(onRowClick).not.toHaveBeenCalled();
});

it("keeps clicks inside the delete dialog from reaching the row", () => {
  const onRowClick = jest.fn();
  render(<div onClick={onRowClick}><DataTableRowActions row={row} /></div>);
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(within(dialog).getByText(/permanently delete/));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(onRowClick).not.toHaveBeenCalled();
  expect(mockDeleteJob).not.toHaveBeenCalled();
});

it("refreshes the list when the job was already deleted", async () => {
  mockDeleteJob.mockResolvedValue({ success: false, error: "Job not found" });
  render(<DataTableRowActions row={row} />);
  confirmDelete();
  await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith({}, "job-1"));
  expect(refresh).toHaveBeenCalled();
});

it("deletes after confirming, runs onDelete and refreshes the list", async () => {
  mockDeleteJob.mockResolvedValue({ success: true });
  const onDelete = jest.fn();
  render(<DataTableRowActions row={row} onDelete={onDelete} />);
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Nightly");
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith({}, "job-1"));
  expect(mockDeleteJob).toHaveBeenCalledWith("job-1");
  expect(onDelete).toHaveBeenCalled();
  expect(refresh).toHaveBeenCalled();
});

it("keeps the list when the delete fails", async () => {
  mockDeleteJob.mockResolvedValue({ success: false, error: "boom" });
  render(<DataTableRowActions row={row} />);
  confirmDelete();
  await waitFor(() => expect(mockDeleteJob).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(mockInvalidate).not.toHaveBeenCalled();
});

it("blocks Edit and Delete for viewers, keeps them focusable and gives the reason on focus", async () => {
  mockRole = "project_viewer";
  render(<DataTableRowActions row={row} />);
  const edit = screen.getByRole("menuitem", { name: "Edit" });
  const del = screen.getByRole("menuitem", { name: "Delete" });
  for (const item of [edit, del]) expect(item).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(edit);
  fireEvent.click(del);
  expect(push).not.toHaveBeenCalled();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  fireEvent.focus(del);
  expect((await screen.findAllByText("Insufficient permissions to delete jobs")).length).toBeGreaterThan(0);
  // Open and Summary stay available to viewers.
  fireEvent.click(screen.getByRole("menuitem", { name: "Quick view" }));
  expect(push).toHaveBeenCalledWith("/jobs?job=job-1", { scroll: false });
});
