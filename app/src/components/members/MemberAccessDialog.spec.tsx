import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { MemberAccessDialog } from "./MemberAccessDialog";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const ROLE_TEXTS = {
  viewer: "Sees all projects, changes nothing. Never on call.",
  editor: "Creates and edits in the projects you pick. Can be on call for them.",
  admin: "Runs the projects you pick and decides who is paged. Can be on call.",
  orgAdmin: "Manages every project and member access. Can be on call.",
};

const renderDialog = (actorRole?: string) =>
  render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[]} onSubmit={jest.fn()} actorRole={actorRole} />);

describe("MemberAccessDialog role options", () => {
  it("says which roles can be on call on the cards and in the popover", async () => {
    renderDialog("org_owner");
    for (const text of Object.values(ROLE_TEXTS)) expect(screen.getByText(text)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Role permissions" }));
    });
    for (const text of Object.values(ROLE_TEXTS)) expect(screen.getAllByText(text).length).toBeGreaterThan(1);
  });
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
