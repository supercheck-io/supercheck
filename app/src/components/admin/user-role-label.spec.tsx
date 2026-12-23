import { fireEvent, render, screen, within } from "@testing-library/react";

import { AdminDataTable } from "./admin-data-table";
import { createUserColumns, type AdminUser } from "./user-columns";
import { UserTableToolbar } from "./user-table-toolbar";

jest.mock("./user-actions", () => ({ UserActions: () => null }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

const users = ["project_admin", "org_owner", "super_admin"].map((role) => ({
  id: role,
  name: `Person ${role.length}`,
  email: `${role.length}@example.com`,
  role,
  createdAt: "2026-01-01T00:00:00Z",
})) as AdminUser[];

const labels = ["Project Admin", "Organization Owner", "Super Admin"];

it("names every role in words, in the table and in the role filter", async () => {
  render(
    <AdminDataTable columns={createUserColumns(jest.fn())} data={users} toolbar={UserTableToolbar} itemName="users" />
  );
  for (const label of labels) expect(await screen.findByText(label)).toBeInTheDocument();

  fireEvent.click(
    screen.getAllByRole("button", { name: /Role/ }).find((button) => button.getAttribute("aria-haspopup") === "dialog")!
  );
  const filter = within(await screen.findByRole("dialog"));
  for (const label of labels) expect(filter.getByText(label)).toBeInTheDocument();
});
