import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import InvitePage from "./page";

const mockReload = jest.fn();
const mockPush = jest.fn();
const mockSignOut = jest.fn(async (): Promise<{ error?: { message?: string } } | undefined> => undefined);
let mockSession: { user: { email: string } } | null = null;
// One router for every render, like the real one.
const mockRouter = { push: (path: string) => mockPush(path) };
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: mockSession }) }));
jest.mock("@/lib/auth/sign-out", () => ({ signOutAndClear: () => mockSignOut() }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isCloudHosted: false, isFetched: true, error: null }) }));
jest.mock("@/hooks/use-project-context", () => ({ clearProjectsCache: jest.fn() }));
jest.mock("@/lib/project-navigation", () => ({
  announceProjectChange: jest.fn(),
  reloadProjectContext: (...args: unknown[]) => mockReload(...args),
}));

const TOKEN = "01a149f7-ce26-70e2-997b-806e9f48d9de";

describe("invite accept page", () => {
  const originalFetch = global.fetch;
  beforeEach(() => {
    jest.useFakeTimers();
    mockReload.mockReset();
    mockPush.mockReset();
    mockSignOut.mockClear();
    mockSession = null;
    sessionStorage.clear();
    global.fetch = jest.fn(async (_url: string, init?: { method?: string }) => ({
      json: async () =>
        init?.method === "POST"
          ? { success: true, data: { organizationName: "Acme", role: "project_editor", message: "ok" } }
          : { success: true, data: { organizationName: "Acme", role: "project_editor", expiresAt: "2099-01-01T00:00:00Z" } },
    })) as unknown as typeof fetch;
  });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
  });

  async function accept() {
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    fireEvent.click(await screen.findByRole("button", { name: /accept invitation/i }));
    await screen.findByRole("button", { name: "Continue" });
  }

  it("lands on the first screen after the automatic redirect", async () => {
    await accept();
    expect(mockReload).not.toHaveBeenCalled();
    act(() => { jest.advanceTimersByTime(3000); });
    expect(mockReload).toHaveBeenCalledWith(expect.any(Function), "/setup/welcome");
  });

  it("lands on the first screen from the button", async () => {
    await accept();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(mockReload).toHaveBeenCalledWith(expect.any(Function), "/setup/welcome");
  });

  function mockInvite(opts: { post?: { status: number; body: Record<string, unknown> } }) {
    global.fetch = jest.fn(async (_url: string, init?: { method?: string }) =>
      init?.method === "POST"
        ? { status: opts.post?.status ?? 401, json: async () => opts.post?.body ?? { success: false, error: "Please sign in first to accept the invitation" } }
        : { status: 200, json: async () => ({ success: true, data: { organizationName: "Acme", role: "project_editor", expiresAt: "2099-01-01T00:00:00Z"} }) },
    ) as unknown as typeof fetch;
  }
  async function clickAccept() {
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    fireEvent.click(await screen.findByRole("button", { name: /accept invitation/i }));
  }

  it("sends a signed-out invitee to sign-up without revealing whether an account exists", async () => {
    mockInvite({});
    await clickAccept();
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/sign-up?invite=${TOKEN}`));
  });

  it("shows a sign-out state, and never redirects, when signed in as another account", async () => {
    mockSession = { user: { email: "other@example.com" } };
    mockInvite({ post: { status: 400, body: { success: false, error: "This invitation is for a different email address", code: "EMAIL_MISMATCH" } } });
    await clickAccept();
    expect(await screen.findByText("other@example.com")).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
    await waitFor(() => expect(mockSignOut).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: /accept invitation/i })).toBeInTheDocument();
  });

  it("drops the token from the links when the invitation itself is invalid", async () => {
    global.fetch = jest.fn(async () => ({ json: async () => ({ success: false, error: "Invitation has expired", code: "INVITE_UNAVAILABLE" }) })) as unknown as typeof fetch;
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    fireEvent.click(await screen.findByRole("button", { name: /go to sign in/i }));
    expect(mockPush).toHaveBeenCalledWith("/sign-in");
    fireEvent.click(screen.getByRole("button", { name: /create new account/i }));
    expect(mockPush).toHaveBeenCalledWith("/sign-up");
  });

  it("shows the sign-out error when the sign-out request rejects", async () => {
    mockSession = { user: { email: "other@example.com" } };
    mockSignOut.mockRejectedValueOnce(new Error("network down"));
    mockInvite({ post: { status: 400, body: { success: false, error: "x", code: "EMAIL_MISMATCH" } } });
    await clickAccept();
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));
    expect(await screen.findByText("network down")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign out/i })).toBeInTheDocument();
  });

  it("keeps the token on the links when a valid invitation fails to accept", async () => {
    mockInvite({ post: { status: 400, body: { success: false, error: "Member limit reached" } } });
    await clickAccept();
    fireEvent.click(await screen.findByRole("button", { name: /go to sign in/i }));
    expect(mockPush).toHaveBeenCalledWith(`/sign-in?invite=${TOKEN}`);
  });

  it("stays on the wrong-account state when sign-out fails", async () => {
    mockSession = { user: { email: "other@example.com" } };
    mockSignOut.mockResolvedValueOnce({ error: { message: "nope" } } as never);
    mockInvite({ post: { status: 400, body: { success: false, error: "x", code: "EMAIL_MISMATCH" } } });
    await clickAccept();
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));
    expect(await screen.findByText("nope")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign out/i })).toBeInTheDocument();
  });

  it("drops the token when accepting finds the invitation expired or used", async () => {
    mockInvite({ post: { status: 400, body: { success: false, error: "Invitation has expired", code: "INVITE_UNAVAILABLE" } } });
    await clickAccept();
    fireEvent.click(await screen.findByRole("button", { name: /go to sign in/i }));
    expect(mockPush).toHaveBeenCalledWith("/sign-in");
  });

  it("keeps the token on the recovery links after a transient load failure", async () => {
    global.fetch = jest.fn(async () => ({ status: 500, json: async () => ({ error: "Failed to fetch invitation details" }) })) as unknown as typeof fetch;
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    fireEvent.click(await screen.findByRole("button", { name: /go to sign in/i }));
    expect(mockPush).toHaveBeenCalledWith(`/sign-in?invite=${TOKEN}`);
  });

  it("drops the token when the invitation no longer exists (404)", async () => {
    global.fetch = jest.fn(async () => ({ status: 404, json: async () => ({ error: "Invitation not found", code: "INVITE_UNAVAILABLE" }) })) as unknown as typeof fetch;
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    fireEvent.click(await screen.findByRole("button", { name: /go to sign in/i }));
    expect(mockPush).toHaveBeenCalledWith("/sign-in");
  });

  it("treats a malformed token as a dead invitation without calling the API", async () => {
    render(<InvitePage params={Promise.resolve({ token: "../x" })} />);
    fireEvent.click(await screen.findByRole("button", { name: /go to sign in/i }));
    expect(mockPush).toHaveBeenCalledWith("/sign-in");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("titles a member-limit refusal as such, not as an invalid invitation", async () => {
    mockInvite({ post: { status: 402, body: { success: false, error: "The organization has reached its member limit.", code: "INVITE_MEMBER_LIMIT" } } });
    await clickAccept();
    expect(await screen.findByRole("heading", { name: /member limit reached/i })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /invalid invitation/i })).not.toBeInTheDocument();
  });

  it("titles a transient load failure as a failure to load", async () => {
    global.fetch = jest.fn(async () => ({ status: 500, json: async () => ({ error: "Failed" }) })) as unknown as typeof fetch;
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    expect(await screen.findByRole("heading", { name: /couldn.t load invitation/i })).toBeInTheDocument();
  });

  async function open(data: Record<string, unknown>, email: string | null = "sam@harborgoods.example") {
    mockSession = email ? { user: { email } } : null;
    global.fetch = jest.fn(async () => ({ status: 200, json: async () => ({ success: true, data: { organizationName: "Harbor Goods", expiresAt: "2099-01-01T00:00:00Z", onCall: true, ...data } }) })) as unknown as typeof fetch;
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    await screen.findByRole("button", { name: /accept invitation/i });
    return screen.getByTestId("invite-access").textContent;
  }

  it("tells the invited editor who invited them, what they can do and where", async () => {
    const access = await open({ role: "project_editor", inviterName: "Priya Nair", projectNames: ["Checkout", "Storefront"] });
    expect(screen.getByRole("heading", { name: "Priya Nair invited you to Harbor Goods" })).toBeInTheDocument();
    expect(screen.getByText("You are signed in as sam@harborgoods.example.")).toBeInTheDocument();
    expect(access).toBe("Your role: EditorCreate and edit in Checkout and Storefront. You can be put on call for them.ProjectsCheckout, Storefront");
  });

  it.each([
    ["project_viewer", true, "Your role: ViewerSee everything and change nothing. Viewers are never on call.ProjectsAll projects, read only"],
    ["project_viewer", false, "Your role: ViewerSee everything and change nothing.ProjectsAll projects, read only"],
    ["org_admin", true, "Your role: Organization adminManage every project, all members and the settings. You can be put on call.ProjectsAll projects"],
    ["org_admin", false, "Your role: Organization adminManage every project, all members and the settings.ProjectsAll projects"],
  ])("describes a %s with on-call %s", async (role, onCall, text) => {
    expect(await open({ role, onCall })).toBe(text);
  });

  it("names no person and no project to a visitor who is signed out", async () => {
    const access = await open({ role: "project_editor" }, null);
    expect(screen.getByRole("heading", { name: "You're invited to Harbor Goods" })).toBeInTheDocument();
    expect(access).toBe("Your role: EditorCreate and edit in the projects you are invited to. You can be put on call for them.");
  });

  it("does not redirect after the page is left during the 3 second wait", async () => {
    await accept();
    cleanup();
    act(() => { jest.advanceTimersByTime(4000); });
    expect(mockReload).not.toHaveBeenCalled();
  });

  function mockDecline(status: number, body: Record<string, unknown>) {
    global.fetch = jest.fn(async (_url: string, init?: { method?: string }) =>
      init?.method === "DELETE"
        ? { status, json: async () => body }
        : { status: 200, json: async () => ({ success: true, data: { organizationName: "Acme", role: "project_editor", expiresAt: "2099-01-01T00:00:00Z" } }) },
    ) as unknown as typeof fetch;
  }
  const declineCalls = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "DELETE");
  async function openDecline() {
    render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Decline" }));
    expect(await screen.findByRole("alertdialog", { name: "Decline this invitation?" })).toBeInTheDocument();
  }

  it("asks once before declining, and keeps the invitation when the answer is no", async () => {
    mockDecline(200, { success: true });
    await openDecline();
    fireEvent.click(screen.getByRole("button", { name: "Keep invitation" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(declineCalls()).toHaveLength(0);
    expect(screen.getByRole("button", { name: /accept invitation/i })).toBeEnabled();
  });

  it("says the invitation was declined and how to get a new one", async () => {
    mockDecline(200, { success: true });
    await openDecline();
    fireEvent.click(screen.getByRole("button", { name: "Decline invitation" }));
    expect(await screen.findByRole("heading", { name: "Invitation declined" })).toBeInTheDocument();
    expect(screen.getByText(/an organization admin can send you a new invitation/)).toBeInTheDocument();
    expect(declineCalls()).toEqual([[`/api/invite/${TOKEN}`, { method: "DELETE" }]]);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("says when the invitation was already over", async () => {
    mockDecline(400, { error: "Invitation has already been used or cancelled", code: "INVITE_UNAVAILABLE" });
    await openDecline();
    fireEvent.click(screen.getByRole("button", { name: "Decline invitation" }));
    expect(await screen.findByRole("heading", { name: "Invitation is no longer open" })).toBeInTheDocument();
  });

  it("keeps the invitation on screen when declining fails", async () => {
    mockDecline(500, { error: "Failed to decline invitation" });
    await openDecline();
    fireEvent.click(screen.getByRole("button", { name: "Decline invitation" }));
    expect(await screen.findByText("Failed to decline invitation")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /accept invitation/i })).toBeEnabled();
  });

  describe("coming back from Google or GitHub sign-in", () => {
    const EMAIL = "sam@harborgoods.example";
    /** The email is in the answer only for the invited account. */
    function mockReturn({ email, post = { status: 200, body: { success: true, data: { organizationName: "Acme", role: "project_editor", message: "" } } } }: { email?: string; post?: { status: number; body: Record<string, unknown> } }) {
      global.fetch = jest.fn(async (_url: string, init?: { method?: string }) =>
        init?.method === "POST"
          ? { status: post.status, json: async () => post.body }
          : { status: 200, json: async () => ({ success: true, data: { organizationName: "Acme", role: "project_editor", expiresAt: "2099-01-01T00:00:00Z", ...(email ? { email } : {}) } }) },
      ) as unknown as typeof fetch;
    }
    const joins = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "POST");
    const load = () => render(<InvitePage params={Promise.resolve({ token: TOKEN })} />);
    /** Accept while signed out, then leave for sign-in. */
    async function acceptSignedOut() {
      mockReturn({ post: { status: 401, body: { error: "Please sign in first to accept the invitation" } } });
      await clickAccept();
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/sign-up?invite=${TOKEN}`));
      cleanup();
      mockPush.mockReset();
    }

    it("joins without asking again", async () => {
      await acceptSignedOut();
      mockReturn({ email: EMAIL });
      load();
      expect(await screen.findByRole("heading", { name: "Welcome to Acme" })).toBeInTheDocument();
      expect(joins()).toHaveLength(1);
    });

    it("never joins somebody who only opened the link", async () => {
      mockReturn({ email: EMAIL });
      load();
      expect(await screen.findByRole("button", { name: /accept invitation/i })).toBeEnabled();
      expect(joins()).toHaveLength(0);
    });

    it("asks again when signing in took longer than 15 minutes", async () => {
      await acceptSignedOut();
      jest.setSystemTime(Date.now() + 15 * 60_000);
      mockReturn({ email: EMAIL });
      load();
      expect(await screen.findByRole("button", { name: /accept invitation/i })).toBeEnabled();
      expect(joins()).toHaveLength(0);
    });

    it("does not carry the answer to another invitation", async () => {
      sessionStorage.setItem("invite-accepted", `01a149f7-ce26-70e2-997b-806e9f48d9df ${Date.now()}`);
      mockReturn({ email: EMAIL });
      load();
      await screen.findByRole("button", { name: /accept invitation/i });
      expect(joins()).toHaveLength(0);
    });

    it("asks again when another account signed in, and forgets the answer", async () => {
      await acceptSignedOut();
      mockReturn({});
      load();
      await screen.findByRole("button", { name: /accept invitation/i });
      cleanup();
      mockReturn({ email: EMAIL });
      load();
      await screen.findByRole("button", { name: /accept invitation/i });
      expect(joins()).toHaveLength(0);
    });

    it.each([
      ["an unverified email", { status: 403, body: { error: "Verify your email", code: "EMAIL_NOT_VERIFIED" } }, `/verify-email?email=${encodeURIComponent(EMAIL)}&invite=${TOKEN}`],
      ["a session that ended", { status: 401, body: { error: "Session changed. Please sign in again." } }, `/sign-up?invite=${TOKEN}`],
    ])("sends %s on, once", async (_name, post, path) => {
      await acceptSignedOut();
      mockReturn({ email: EMAIL, post });
      load();
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith(path));
      expect(joins()).toHaveLength(1);
      expect(sessionStorage.getItem("invite-accepted")).toBeNull();
    });

    it.each([
      ["Member limit reached", { status: 402, body: { error: "The organization has reached its member limit.", code: "INVITE_MEMBER_LIMIT" } }],
      ["Invalid invitation", { status: 400, body: { error: "Invitation has expired", code: "INVITE_UNAVAILABLE" } }],
    ])("shows: %s", async (title, post) => {
      await acceptSignedOut();
      mockReturn({ email: EMAIL, post });
      load();
      expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
    });
  });
});
