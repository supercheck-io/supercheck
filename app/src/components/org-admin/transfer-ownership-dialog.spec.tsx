import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { clearProjectsCache } from "@/hooks/use-project-context";
import { reloadProjectContext } from "@/lib/project-navigation";
import { signInAgainForOrganization } from "@/lib/sign-in-again";
import { TransferOwnershipDialog } from "./transfer-ownership-dialog";

jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));
jest.mock("@/hooks/use-project-context", () => ({ clearProjectsCache: jest.fn() }));
jest.mock("@/lib/project-navigation", () => ({ reloadProjectContext: jest.fn() }));
jest.mock("@/lib/sign-in-again", () => ({ signInAgainForOrganization: jest.fn() }));

const members = [
  { id: "u-owner", name: "Olivia Owner", email: "olivia@example.com", role: "org_owner" },
  { id: "u-editor", name: "Eli Editor", email: "eli@example.com", role: "project_editor" },
  { id: "u-unnamed", name: "", email: "nameless@example.com", role: "project_viewer" },
];
const onOpenChange = jest.fn();
const onInvite = jest.fn();
const fetchMock = jest.fn();
const reply = (body: unknown) => fetchMock.mockResolvedValueOnce({ json: async () => body });

const show = (list = members) =>
  render(<TransferOwnershipDialog organizationId="org-1" organizationName=" Acme " members={list} open onOpenChange={onOpenChange} onInvite={onInvite} />);
const submit = () => screen.getByRole("button", { name: "Transfer ownership" });
const typeName = (value: string) => fireEvent.change(screen.getByLabelText(/Type the organization name/), { target: { value } });
const choose = (name: RegExp) => {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "New owner" }), { key: "ArrowDown" });
  fireEvent.keyDown(screen.getByRole("option", { name }), { key: "Enter" });
};

beforeAll(() => {
  // jsdom has no layout; Radix scrolls the highlighted option into view.
  Element.prototype.scrollIntoView = jest.fn();
});
beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("offers every member except the owner, with their email and role", () => {
  show();
  fireEvent.keyDown(screen.getByRole("combobox", { name: "New owner" }), { key: "ArrowDown" });
  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(2);
  expect(within(options[0]).getByText("Project Editor, eli@example.com")).toBeInTheDocument();
  expect(within(options[1]).getByText("nameless@example.com")).toBeInTheDocument();
  expect(within(options[1]).getByText("Project Viewer")).toBeInTheDocument();
});

it("needs both a member and the exact name, then transfers and reloads with the new role", async () => {
  show();
  typeName("Acme");
  expect(submit()).toBeDisabled();
  choose(/Eli Editor/);
  expect(submit()).toBeEnabled();
  typeName("acme");
  expect(submit()).toBeDisabled();
  typeName("Acme");
  reply({ success: true });
  fireEvent.click(submit());
  expect(await screen.findByText("Ownership transferred")).toBeInTheDocument();
  expect(screen.getByText(/Eli Editor now owns/)).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith("/api/organizations/org-1/transfer-ownership", expect.objectContaining({
    method: "POST", body: JSON.stringify({ memberId: "u-editor", confirmName: "Acme" }),
  }));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(reloadProjectContext).toHaveBeenCalledWith(clearProjectsCache, "/org-admin?tab=members");
});

it("asks for a new sign-in when the session is old", async () => {
  show();
  choose(/Eli Editor/);
  typeName("Acme");
  reply({ code: "REAUTH_REQUIRED" });
  fireEvent.click(submit());
  fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
  expect(signInAgainForOrganization).toHaveBeenCalledWith("org-1");
});

it("shows a refusal or a lost connection and keeps what was entered", async () => {
  show();
  choose(/Eli Editor/);
  typeName("Acme");
  reply({ error: "Member not found" });
  fireEvent.click(submit());
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Member not found"));
  fetchMock.mockRejectedValueOnce(new Error("offline"));
  await waitFor(() => expect(submit()).toBeEnabled());
  fireEvent.click(submit());
  await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining("Lost contact")));
  expect(screen.getByLabelText(/Type the organization name/)).toHaveValue("Acme");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(reloadProjectContext).not.toHaveBeenCalled();
});

it("points to an invitation when the owner is alone", () => {
  show(members.slice(0, 1));
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Invite member" }));
  expect(onInvite).toHaveBeenCalledTimes(1);
});
