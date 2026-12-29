import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { MemberAccessDialog } from "./MemberAccessDialog";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));

const render = (ui: React.ReactElement) => {
  const client = new QueryClient();
  return renderPlain(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};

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
    fireEvent.click(screen.getByRole("button", { name: /Send invitation/i }));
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
  const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Update access" });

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

describe("MemberAccessDialog with one project", () => {
  const invite = async () => {
    render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[{ id: "p1", name: "Checkout" }]} onSubmit={jest.fn()} actorRole="org_owner" />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  };

  it("ticks it, again after Viewer, and says which role is chosen", async () => {
    await invite();
    expect(screen.getByText("(1 selected)")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Editor/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByText("Viewer"));
    fireEvent.click(screen.getByText("Editor"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.getByText("(1 selected)")).toBeTruthy();
  });

  it("lets it be unticked", async () => {
    await invite();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.getByText("(0 selected)")).toBeTruthy();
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

  it("does not send a batch over the seats, and says the price of extra members on Pro", async () => {
    await openInvite({ seats: { plan: "pro", current: 9, limit: 10, extraMemberPriceCents: 1234 } });
    type("a@x.com b@x.com");
    expect(screen.getByText(/9 of 10 seats used\. This sends 2 invitations\./)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("11 seats needed, your plan has 10.");
    expect(screen.getByRole("alert").textContent).toContain("$12.34 per member per month");
    const button = () => screen.getByRole("button", { name: /^Send/ }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    type("a@x.com");
    expect(button().disabled).toBe(false);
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
    // Saving waits for the on-call check.
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Update access" }).disabled).toBe(false));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update access" })); });
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ id: "u1", role: "project_viewer" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

const link = "https://app.example.com/invite/1";
/** An answer the test releases by hand, to act while a request is in flight. */
function held() {
  let release!: (value: object | undefined) => void;
  return { promise: new Promise<object | undefined>((resolve) => { release = resolve; }), release: (value?: object) => release(value) };
}
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("a batch that does not go to plan", () => {
  it("stops when the organization changed, but not at another 409", async () => {
    const onSubmit = jest.fn()
      .mockResolvedValueOnce({ error: "Invitation already sent to this email", status: 409 })
      .mockResolvedValueOnce({ error: "Selected organization changed.", status: 409, code: "organization_changed" });
    await openInvite({ onSubmit });
    type("a@x.com b@x.com c@x.com");
    await send();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").textContent).toContain("Selected organization changed.");
  });

  it("sends nothing more once it is gone, and still hands over the link of the request in flight", async () => {
    const first = held();
    const onSubmit = jest.fn().mockReturnValueOnce(first.promise);
    const { unmount } = render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[]} onSubmit={onSubmit} />);
    await settle();
    fireEvent.click(button(/^Viewer/));
    type("nomail@x.com b@x.com");
    await send();
    unmount();
    await act(async () => first.release({ inviteLink: link }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("nomail@x.com"), expect.objectContaining({ action: expect.objectContaining({ label: "Copy link" }) }));
  });

  it("locks role and projects while sending", async () => {
    const first = held();
    render(<MemberAccessDialog open onOpenChange={jest.fn()} mode="invite" projects={[{ id: "11111111-1111-4111-8111-111111111111", name: "Checkout" }]} onSubmit={() => first.promise} />);
    await settle();
    fireEvent.click(button("Select all"));
    type("a@x.com");
    await send();
    for (const name of [/^Viewer/, /^Editor/, "Select all", "Clear"]) expect(button(name).disabled).toBe(true);
    expect((screen.getByRole("checkbox") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => first.release());
    expect(button(/^Viewer/).disabled).toBe(false);
  });

  it("drops an old link once the address is invited again", async () => {
    const onSubmit = jest.fn().mockResolvedValueOnce({ inviteLink: link }).mockResolvedValue(undefined);
    await openInvite({ onSubmit });
    type("nomail@x.com");
    await send();
    type("nomail@x.com");
    await send();
    expect(screen.queryByRole("button", { name: "Copy invite link for nomail@x.com" })).toBeNull();
    expect(screen.getByText("1 of 1 invited")).toBeTruthy();
  });

  it("does not call a lost answer a failure or offer the address again", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    await openInvite({ onSubmit: jest.fn().mockRejectedValue(new TypeError("Failed to fetch")) });
    type("a@x.com b@x.com");
    await send();
    expect(screen.getAllByText("No clear answer from the server. Check the Members list before you send it again.")).toHaveLength(1);
    // The second one was never sent, so it can be.
    expect(box().value).toBe("b@x.com");
  });

  it("keeps the unsent addresses and the reason through a close, and opens empty after a full send", async () => {
    const onSubmit = jest.fn().mockResolvedValueOnce({ error: "Team member limit reached.", status: 403 }).mockResolvedValue(undefined);
    const dialog = (open: boolean) => <MemberAccessDialog open={open} onOpenChange={jest.fn()} mode="invite" projects={[]} onSubmit={onSubmit} />;
    const { rerender } = render(dialog(true));
    await settle();
    const reopen = async () => { rerender(dialog(false)); rerender(dialog(true)); await settle(); };
    fireEvent.click(button(/^Viewer/));
    type("a@x.com b@x.com");
    await send();
    await reopen();
    expect(box().value).toBe("a@x.com\nb@x.com");
    expect(screen.getByRole("alert").textContent).toContain("Team member limit reached.");
    await send();
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ role: "project_viewer" }));
    await reopen();
    expect(box().value).toBe("");
    expect(screen.queryByText(/invited$/)).toBeNull();
  });
});
