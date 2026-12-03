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

const row = { original: { id: "job-1", name: "Nightly" } } as never;

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = "project_admin";
});

it("names each action after the job and links Open to the job page", () => {
  render(<DataTableRowActions row={row} />);
  expect(screen.getByRole("link", { name: "Open Nightly" })).toHaveAttribute("href", "/jobs/job-1");
  expect(screen.getByRole("link", { name: "Edit Nightly" })).toHaveAttribute("href", "/jobs/edit/job-1");
  expect(screen.getByRole("button", { name: "Delete Nightly" })).toBeEnabled();
});

it("links Edit to the editor without bubbling to the row", () => {
  const onRowClick = jest.fn();
  render(<div onClick={onRowClick}><DataTableRowActions row={row} /></div>);
  const edit = screen.getByRole("link", { name: "Edit Nightly" });
  expect(edit).toHaveAttribute("href", "/jobs/edit/job-1");
  fireEvent.click(edit);
  expect(onRowClick).not.toHaveBeenCalled();
});

it("keeps clicks inside the delete dialog from reaching the row", () => {
  const onRowClick = jest.fn();
  render(<div onClick={onRowClick}><DataTableRowActions row={row} /></div>);
  fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(within(dialog).getByText(/permanently delete/));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(onRowClick).not.toHaveBeenCalled();
  expect(mockDeleteJob).not.toHaveBeenCalled();
});

it("refreshes the list when the job was already deleted", async () => {
  mockDeleteJob.mockResolvedValue({ success: false, error: "Job not found" });
  render(<DataTableRowActions row={row} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith({}, "job-1"));
  expect(refresh).toHaveBeenCalled();
});

it("deletes after confirming and refreshes the list", async () => {
  mockDeleteJob.mockResolvedValue({ success: true });
  render(<DataTableRowActions row={row} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent("Nightly");
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith({}, "job-1"));
  expect(mockDeleteJob).toHaveBeenCalledWith("job-1");
  expect(refresh).toHaveBeenCalled();
});

it("keeps the list when the delete fails", async () => {
  mockDeleteJob.mockResolvedValue({ success: false, error: "boom" });
  render(<DataTableRowActions row={row} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(mockDeleteJob).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(mockInvalidate).not.toHaveBeenCalled();
});

it("blocks Edit and Delete for viewers but keeps them focusable, with the reason on focus", async () => {
  mockRole = "project_viewer";
  render(<DataTableRowActions row={row} />);
  expect(screen.getByRole("link", { name: "Open Nightly" })).toBeInTheDocument();
  const edit = screen.getByRole("button", { name: "Edit Nightly" });
  const del = screen.getByRole("button", { name: "Delete Nightly" });
  for (const button of [edit, del]) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
  }
  fireEvent.click(edit);
  fireEvent.click(del);
  expect(push).not.toHaveBeenCalled();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  fireEvent.focus(edit);
  expect((await screen.findAllByText("Insufficient permissions to edit jobs")).length).toBeGreaterThan(0);
});

it("runs onDelete, then refreshes, after a delete", async () => {
  mockDeleteJob.mockResolvedValue({ success: true });
  const onDelete = jest.fn();
  render(<DataTableRowActions row={row} onDelete={onDelete} />);
  fireEvent.click(screen.getByRole("button", { name: "Delete Nightly" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(onDelete).toHaveBeenCalled());
  expect(refresh).toHaveBeenCalled();
});
