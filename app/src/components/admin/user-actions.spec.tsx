import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { UserActions } from "./user-actions";

jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "admin" } } }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("./impersonate-dialog", () => ({ ImpersonateDialog: () => null }));
jest.mock("./ban-user-dialog", () => ({ BanUserDialog: () => null }));
jest.mock("./delete-user-dialog", () => ({ DeleteUserDialog: () => null }));

const user = (id: string, twoFactorEnabled: boolean) => ({ id, name: "Ada", email: "ada@example.com", createdAt: "", twoFactorEnabled });
const openMenu = () => {
  const trigger = screen.getByRole("button", { name: "Open actions for Ada" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.keyDown(trigger, { key: "Enter" });
};

it("offers the reset only for another user with two-factor on, and confirms before calling the API", async () => {
  const onUserUpdate = jest.fn();
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ success: true }) })) as unknown as typeof fetch;
  const { unmount } = render(<UserActions user={user("u1", false)} onUserUpdate={onUserUpdate} />);
  openMenu();
  expect(await screen.findByText("Delete User")).toBeInTheDocument();
  expect(screen.queryByText("Reset two-factor")).not.toBeInTheDocument();
  unmount();

  render(<UserActions user={user("u1", true)} onUserUpdate={onUserUpdate} />);
  openMenu();
  fireEvent.click(await screen.findByText("Reset two-factor"));
  expect(await screen.findByText("Reset two-factor for Ada?")).toBeInTheDocument();
  expect(global.fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Reset two-factor" }));
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/admin/users/u1/two-factor", { method: "DELETE" }));
  await waitFor(() => expect(onUserUpdate).toHaveBeenCalled());
});

it("never offers a super admin a reset of their own account", async () => {
  render(<UserActions user={user("admin", true)} onUserUpdate={jest.fn()} />);
  openMenu();
  expect(await screen.findByText("Can't Delete Yourself")).toBeInTheDocument();
  expect(screen.queryByText("Reset two-factor")).not.toBeInTheDocument();
});

it("disables impersonation for a super admin row", async () => {
  render(<UserActions user={{ ...user("u2", false), role: "super_admin" }} onUserUpdate={jest.fn()} />);
  openMenu();
  const item = await screen.findByText("Can't Impersonate a Super Admin");
  expect(item.closest("[role=menuitem]")).toHaveAttribute("aria-disabled", "true");
});
