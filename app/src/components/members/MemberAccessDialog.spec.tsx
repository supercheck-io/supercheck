import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { MemberAccessDialog } from "./MemberAccessDialog";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const renderDialog = (actorRole?: string) =>
  render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[]} onSubmit={jest.fn()} actorRole={actorRole} />);

describe("MemberAccessDialog role options", () => {
  it("does not offer Org Admin to an org_admin actor", () => {
    renderDialog("org_admin");
    expect(screen.getByText("Viewer")).toBeTruthy();
    expect(screen.queryByText("Org Admin")).toBeNull();
  });

  it("offers Org Admin to an org_owner actor", () => {
    renderDialog("org_owner");
    expect(screen.getByText("Org Admin")).toBeTruthy();
  });
});

describe("MemberAccessDialog validation", () => {
  it("says a malformed email is invalid even when no project is selected yet", async () => {
    const onSubmit = jest.fn();
    render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[]} onSubmit={onSubmit} />);
    // The dialog resets its form in a timeout on open; let it run before typing.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    fireEvent.change(screen.getByLabelText(/Email Address/i), { target: { value: "not-an-email" } });
    fireEvent.click(screen.getByRole("button", { name: /Send Invitation/i }));
    expect(toast.error).toHaveBeenCalledWith("Please enter a valid email address");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

async function openInvite(props: Partial<React.ComponentProps<typeof MemberAccessDialog>>) {
  render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[]} onSubmit={jest.fn()} {...props} />);
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  // Viewers need no project selection.
  fireEvent.click(screen.getByRole("button", { name: /^Viewer/ }));
}
const type = (value: string) => fireEvent.change(screen.getByLabelText("Email addresses"), { target: { value } });
const send = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Send/ })); });
const box = () => screen.getByLabelText("Email addresses") as HTMLTextAreaElement;

describe("inviting several people", () => {
  it("invites each address once and keeps only the refused ones in the box", async () => {
    const onSubmit = jest.fn(async ({ email }: { email: string }) =>
      email === "member@x.com" ? { error: "User is already a member of this organization", status: 400 }
        : email === "nomail@x.com" ? { inviteLink: "https://app.example.com/invite/1" }
          : undefined);
    await openInvite({ onSubmit });
    type("A@x.com, member@x.com\nnomail@x.com a@x.com b@x.com");
    await send();

    expect(onSubmit.mock.calls.map(([data]) => data.email)).toEqual(["a@x.com", "member@x.com", "nomail@x.com", "b@x.com"]);
    expect(screen.getByText("3 of 4 invited")).toBeTruthy();
    expect(screen.getByText("User is already a member of this organization")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy invite link for nomail@x.com" })).toBeTruthy();
    expect(box().value).toBe("member@x.com");
  });

  it("keeps the invite link of an unsent email through the next send", async () => {
    const onSubmit = jest.fn(async ({ email }: { email: string }) =>
      email === "nomail@x.com" ? { inviteLink: "https://app.example.com/invite/1" } : undefined);
    await openInvite({ onSubmit });
    type("nomail@x.com");
    await send();
    type("a@x.com");
    await send();
    expect(screen.getByRole("button", { name: "Copy invite link for nomail@x.com" })).toBeTruthy();
    expect(screen.getByText("2 of 2 invited")).toBeTruthy();
  });

  it("sends nothing while an entry is not an address", async () => {
    const onSubmit = jest.fn();
    await openInvite({ onSubmit });
    type("a@x.com bob");
    fireEvent.blur(box());
    expect(screen.getByText("Not an email address: bob")).toBeTruthy();
    await send();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("stops at the hourly limit, says when to retry and keeps the unsent addresses", async () => {
    const onSubmit = jest.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ error: "Rate limit exceeded. Maximum 10 invitations per hour.", status: 429, retryAfter: 90 });
    await openInvite({ onSubmit });
    type("a@x.com b@x.com c@x.com");
    await send();

    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain("Try again in about 2 minutes.");
    expect(box().value).toBe("b@x.com\nc@x.com");
  });

  it("does not send a list longer than the hourly limit", async () => {
    await openInvite({ maxPerBatch: 2 });
    type("a@x.com b@x.com c@x.com");
    expect(screen.getByRole("alert").textContent).toContain("Remove 1 address");
    expect((screen.getByRole("button", { name: "Send 3 invitations" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("warns with the extra-member price before a Pro batch goes over the seats", async () => {
    await openInvite({ seats: { plan: "pro", current: 9, limit: 10, extraMemberPriceCents: 1234 } });
    type("a@x.com b@x.com");
    expect(screen.getByText(/9 of 10 seats used\. This sends 2 invitations\./)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Only 1 seat is free.");
    expect(screen.getByRole("alert").textContent).toContain("$12.34 per member per month");
  });

  it("shows no numbers when the seats cannot be read, and no seat line without a limit", async () => {
    await openInvite({ seats: null });
    expect(screen.getByText(/Seat count unavailable/)).toBeTruthy();
    cleanup();
    await openInvite({});
    expect(screen.queryByText(/seat/i)).toBeNull();
  });
});

describe("editing one member", () => {
  it("sends the member once and closes", async () => {
    const onSubmit = jest.fn(async () => undefined);
    const onOpenChange = jest.fn();
    const member = { id: "u1", name: "Ann", email: "ann@x.com", role: "project_viewer", selectedProjects: [] };
    render(<MemberAccessDialog open onOpenChange={onOpenChange} mode="edit" member={member} projects={[]} onSubmit={onSubmit} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update Access" })); });
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ id: "u1", role: "project_viewer" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
