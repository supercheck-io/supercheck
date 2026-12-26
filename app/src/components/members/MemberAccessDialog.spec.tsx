import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { MemberAccessDialog } from "./MemberAccessDialog";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));

const render = (ui: React.ReactElement) => renderPlain(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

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

describe("MemberAccessDialog on-call warning", () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });
  /** Answers per query string: what the server says for that role and those projects. */
  const answer = (offCall: (query: URLSearchParams) => Promise<object[]> | object[]) => {
    const fetchMock = jest.fn(async (url: string) => ({ ok: true, json: async () => ({ offCall: await offCall(new URL(url, "http://localhost").searchParams) }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  };
  const primary = { id: "s1", name: "Primary", projects: ["Checkout", "Payments", "Search"], nobodyLeft: [{ project: "Payments", coveredUntil: null }, { project: "Search", coveredUntil: new Date(Date.now() + 3_600_000).toISOString() }] };
  const nights = { id: "s2", name: "Nights", projects: ["Checkout"], nobodyLeft: [] };
  const member = { id: "u1", name: "Priya", email: "priya@example.com", role: "project_editor", selectedProjects: ["p1"] };
  const renderEdit = async (onSubmit = jest.fn()) => {
    render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="edit" member={member} projects={[{ id: "p1", name: "Checkout" }]} onSubmit={onSubmit} actorRole="org_owner" />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await waitFor(() => expect(save().disabled).toBe(false));
    return onSubmit;
  };
  const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Update Access" });

  it("names the schedules, says where nobody is left, and still lets the change be saved", async () => {
    const fetchMock = answer((query) => (query.get("role") === "project_viewer" ? [primary, nights] : []));
    const onSubmit = await renderEdit(jest.fn(async () => ({ warning: "Nobody is left to page" })));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/organizations/members/u1/on-call?role=project_editor&project=p1", expect.anything());
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByText("Viewer"));
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toContain("Priya will no longer be on call for");
    expect(text).toContain("Primary in Checkout, Payments, SearchNobody else is on call in PaymentsCovered in Search until ");
    expect(text).toContain(", then nobody is on call");
    expect(text).toContain("Nights in Checkout");
    expect(text).toContain("first add another person to the schedule");
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ role: "project_viewer" })));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Nobody is left to page"));
  });

  it("waits for the answer before it can be saved, and drops the warning when the role is set back", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    answer(async (query) => { if (query.get("role") !== "project_viewer") return []; await held; return [nights]; });
    await renderEdit();
    fireEvent.click(screen.getByText("Viewer"));
    expect(save().disabled).toBe(true);
    await act(async () => release());
    expect((await screen.findByRole("alert")).textContent).toContain("Others on the schedule are paged instead");
    expect(save().disabled).toBe(false);
    fireEvent.click(screen.getByText("Editor"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("asks nothing while no project is selected", async () => {
    const fetchMock = answer(() => [primary]);
    await renderEdit();
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says so when the check fails, and does not block the change", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, json: async () => ({ error: "no" }) })) as unknown as typeof fetch;
    await renderEdit();
    expect(screen.getByRole("alert").textContent).toContain("Could not check the on-call schedules");
    expect(save().disabled).toBe(false);
  });
});
