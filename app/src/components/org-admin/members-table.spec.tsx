import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderPlain, screen } from "@testing-library/react";
import { MembersTable } from "./members-table";

const render = (ui: React.ReactElement) => renderPlain(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "u1" } } }) }));
jest.mock("@/components/members/MemberAccessDialog", () => ({ MemberAccessDialog: () => null }));

const member = (id: string, role: string) =>
  ({ type: "member", id, name: `N-${id}`, email: `${id}@x.io`, role, image: null, joinedAt: new Date().toISOString(), projects: [] }) as never;

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
  global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never;
});

describe("MembersTable", () => {
  it("threads currentUserRole so an org_owner can act on org_admin rows but not their own", async () => {
    render(
      <MembersTable
        members={[member("u1", "org_owner"), member("u2", "org_admin")]}
        onMemberUpdate={jest.fn()}
        onInviteMember={jest.fn()}
        currentUserRole="org_owner"
      />,
    );
    expect(await screen.findByLabelText("Open actions for N-u2")).toBeTruthy();
    expect(screen.queryByLabelText("Open actions for N-u1")).toBeNull();
  });

  it("names the roles in the filter as the table does", async () => {
    render(
      <MembersTable
        members={[member("u1", "org_owner"), member("u2", "project_viewer")]}
        onMemberUpdate={jest.fn()}
        onInviteMember={jest.fn()}
        currentUserRole="org_owner"
      />,
    );
    const trigger = (await screen.findAllByRole("button", { name: "Role" })).find((button) => button.getAttribute("aria-haspopup") === "dialog")!;
    fireEvent.click(trigger);
    const labels = (await screen.findAllByRole("option")).map((option) => option.querySelector("span.truncate")?.textContent);
    expect(labels.sort()).toEqual(["Org Owner", "Project Viewer"]);
  });
});
