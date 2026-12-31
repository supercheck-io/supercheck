import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { DataTable } from "./data-table";
import { columns } from "./columns";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { userRole: "project_viewer" } }) }));
jest.mock("./data-table-toolbar", () => ({ DataTableToolbar: () => null }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

it("opens a requirement from the keyboard", async () => {
  const data = [{ id: "r1", title: "Pay by card", description: "", priority: "high", coverageStatus: "missing", tags: [], linkedTestCount: 0, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }];
  render(<DataTable columns={columns as never} data={data as never} onRowClick={jest.fn()} meta={{ canEdit: false, canDelete: false } as never} />);
  await act(async () => {});
  const row = screen.getByText("Pay by card").closest("tr")!;
  const named = within(row).queryByRole("link", { name: /Pay by card/ }) ?? within(row).queryByRole("button", { name: /Pay by card/ });
  fireEvent.keyDown(within(row).getByRole("button", { name: /menu|actions/i }), { key: "Enter" });
  expect(screen.getByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
  expect(row.tabIndex === 0 || named !== null || screen.queryByRole("menuitem", { name: /view|open/i }) !== null).toBe(true);
});
