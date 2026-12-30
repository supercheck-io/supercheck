import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createMemberColumns, type OrgMember } from "./member-columns";

const render = (ui: React.ReactElement) => renderPlain(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

type DialogProps = {
  open?: boolean;
  isLoading?: boolean;
  member?: { email: string };
  onSubmit?: (data: { role: string; selectedProjects: string[]; email: string }) => Promise<{ successMessage?: string } | void>;
};
jest.mock("@/components/members/MemberAccessDialog", () => ({
  MemberAccessDialog: (props: DialogProps) => {
    if (!props.open || !props.onSubmit) return null;
    return React.createElement(
      "button",
      {
        type: "button",
        disabled: props.isLoading,
        // The real dialog catches a failed submit and shows the error.
        onClick: () => void props.onSubmit!({ role: "project_editor", selectedProjects: [], email: "u2@x.io" }).catch(() => {}),
      },
      props.isLoading ? "Updating..." : "Update access",
    );
  },
}));

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));

const member = (id: string, role: OrgMember["role"]) =>
  ({ type: "member", id, name: `N-${id}`, email: `${id}@x.io`, role, image: null, joinedAt: new Date().toISOString(), projects: [] }) as unknown as OrgMember;

function renderActions(m: OrgMember, currentUserId: string, currentUserRole: string) {
  const col = createMemberColumns(jest.fn(), [], currentUserId, currentUserRole).find((c) => c.id === "actions")!;
  const cell = col.cell as (ctx: unknown) => React.ReactElement;
  render(cell({ row: { original: m } }));
}

describe("member actions cell", () => {
  it("offers actions on another member's row", () => {
    renderActions(member("u2", "project_editor"), "u1", "org_admin");
    expect(screen.getByLabelText("Open actions for N-u2")).toBeTruthy();
  });

  it("hides actions on the viewer's own row", () => {
    renderActions(member("u1", "project_editor"), "u1", "org_admin");
    expect(screen.queryByLabelText(/Open actions/)).toBeNull();
  });

  it("hides actions on org_admin rows unless the viewer is org_owner", () => {
    renderActions(member("u2", "org_admin"), "u1", "org_admin");
    expect(screen.queryByLabelText(/Open actions/)).toBeNull();
  });

  it("lets an org_owner act on org_admin rows", () => {
    renderActions(member("u2", "org_admin"), "u1", "org_owner");
    expect(screen.getByLabelText("Open actions for N-u2")).toBeTruthy();
  });

  it("disables Update access while the member update is in flight", async () => {
    let resolvePut: (value: unknown) => void = () => {};
    const json = (body: unknown) => ({
      ok: true,
      headers: { get: () => "application/json" },
      json: async () => body,
    });
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/projects") return Promise.resolve(json({ success: true, data: [] }));
      if (url.startsWith("/api/projects/members/")) return Promise.resolve(json({ success: true, projects: [] }));
      return new Promise((resolve) => { resolvePut = resolve; });
    }) as unknown as typeof fetch;

    renderActions(member("u2", "project_editor"), "u1", "org_admin");
    const trigger = screen.getByLabelText("Open actions for N-u2");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Edit access/ }));

    fireEvent.click(await screen.findByRole("button", { name: "Update access" }));
    expect(await screen.findByRole("button", { name: "Updating..." })).toBeDisabled();

    resolvePut(json({ success: true, message: "ok" }));
    await screen.findByRole("button", { name: "Update access" });
  });

  it.each([
    ["success: false", () => Promise.resolve({ ok: true, headers: { get: () => "application/json" }, json: async () => ({ success: false, error: "nope" }) })],
    ["a rejected fetch", () => Promise.reject(new Error("network"))],
  ])("re-enables Update access after %s so the user can retry", async (_label, put) => {
    const json = (body: unknown) => ({ ok: true, headers: { get: () => "application/json" }, json: async () => body });
    const putMock = jest.fn(put);
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/projects") return Promise.resolve(json({ success: true, data: [] }));
      if (url.startsWith("/api/projects/members/")) return Promise.resolve(json({ success: true, projects: [] }));
      return putMock();
    }) as unknown as typeof fetch;

    renderActions(member("u2", "project_editor"), "u1", "org_admin");
    const trigger = screen.getByLabelText("Open actions for N-u2");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Edit access/ }));

    fireEvent.click(await screen.findByRole("button", { name: "Update access" }));
    const button = await screen.findByRole("button", { name: "Update access" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2));
  });

  it("names the schedules before removing someone, and says afterwards which have nobody left", async () => {
    // A second admin took the last other person off meanwhile, so the result is worse than the warning.
    const lost = (nobodyLeft: object[]) => [{ id: "s1", name: "Primary", projects: ["Checkout"], nobodyLeft }];
    global.fetch = jest.fn(async (_url: string, init?: RequestInit) => ({
      ok: true, json: async () => (init?.method === "DELETE" ? { success: true, data: { offCall: lost([{ project: "Checkout", coveredUntil: null }]) } } : { offCall: lost([]) }),
    })) as unknown as typeof fetch;
    renderActions(member("u2", "project_editor"), "u1", "org_admin");
    expect(global.fetch).not.toHaveBeenCalled();
    const trigger = screen.getByLabelText("Open actions for N-u2");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Remove member/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("Primary in Checkout");
    expect(global.fetch).toHaveBeenCalledWith("/api/organizations/members/u2/on-call?", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Remove Member" }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Primary: Nobody else is on call. Add someone to the schedule."));
  });
});

describe("a declined invitation", () => {
  const invitation = { type: "invitation", id: "i1", email: "no@x.io", role: "project_viewer", status: "rejected", expiresAt: "2099-01-01T00:00:00Z", inviterName: "A", inviterEmail: "a@x.io" } as const;
  const cell = (id: string, onUpdate = jest.fn()) => {
    const column = createMemberColumns(onUpdate, [], "u1", "org_admin").find((c) => c.id === id)!;
    render((column.cell as (ctx: unknown) => React.ReactElement)({ row: { original: invitation } }));
  };

  it("shows as Declined", () => {
    cell("status");
    expect(screen.getByText("Declined")).toBeInTheDocument();
  });

  it("can be cleared from the list, but not resent", async () => {
    const onUpdate = jest.fn();
    global.fetch = jest.fn(async () => ({ json: async () => ({ success: true }) })) as unknown as typeof fetch;
    cell("actions", onUpdate);
    fireEvent.keyDown(screen.getByLabelText("Open actions for no@x.io"), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "Remove from list" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Resend invitation" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from list" }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith("/api/organizations/members/invite/i1", { method: "DELETE" });
  });
});
