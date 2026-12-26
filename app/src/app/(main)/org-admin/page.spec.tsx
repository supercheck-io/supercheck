import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import OrgAdminDashboard from "./page";

const mockReplace = jest.fn();
let mockSearchParams = new URLSearchParams("tab=integrations");
const mockRouter = { replace: mockReplace };
const mockSetBreadcrumbs = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => "/org-admin",
  useSearchParams: () => mockSearchParams,
}));
jest.mock("@/components/breadcrumb-context", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));
jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: () => ({ isCloudHosted: true }),
}));
const mockRefetchDetails = jest.fn();
let mockDialogProps: { onSubmit: (data: object) => Promise<unknown> };
const mockInvalidateMembers = jest.fn();
const loadedOrgDetails = { details: { id: "org-1", name: "Test organization" }, isLoading: false, error: null, refetch: mockRefetchDetails };
let mockOrgDetails: Omit<typeof loadedOrgDetails, "details" | "error"> & { details: { id: string; name: string } | null; error: Error | null } = loadedOrgDetails;
const loadedOrgMembers = {
  members: [{ id: "user-1", name: "Olivia Owner", role: "org_owner" }],
  invitations: [],
  currentUserRole: "org_owner",
  isLoading: false,
  error: null as Error | null,
  refetch: jest.fn(),
};
// What useOrgMembers returns when its request fails: no members, and the viewer role as a fallback.
const failedOrgMembers = { ...loadedOrgMembers, members: [], currentUserRole: "project_viewer", error: new Error("Failed to fetch organization members") };
let mockOrgMembers: typeof loadedOrgMembers = loadedOrgMembers;
const loadedOrgProjects = { projects: [] as { id: string; name: string }[], isLoading: false, error: null as Error | null, refetch: jest.fn() };
let mockOrgProjects = loadedOrgProjects;
let mockProjectId = "project-1";
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ projectId: mockProjectId }),
}));
jest.mock("@/hooks/use-organization", () => ({
  useOrgDetails: () => mockOrgDetails,
  useOrgMembers: () => mockOrgMembers,
  useOrgProjects: () => mockOrgProjects,
  useOrgDataInvalidation: () => ({
    invalidateStats: jest.fn(),
    invalidateMembers: mockInvalidateMembers,
    invalidateProjects: jest.fn(),
    invalidateDetails: jest.fn(),
  }),
}));
jest.mock("@/components/admin/audit-logs-table", () => ({
  AuditLogsTable: () => null,
}));
jest.mock("@/components/admin/cli-tokens-table", () => ({
  CliTokensTable: () => null,
}));
jest.mock("@/components/org-admin/members-table", () => ({
  MembersTable: ({ onInviteMember }: { onInviteMember: () => void }) => (
    <><p>Members table</p><button type="button" onClick={onInviteMember}>Open invite</button></>
  ),
}));
jest.mock("@/components/org-admin/projects-table", () => ({
  ProjectsTable: () => <p>Projects table</p>,
}));
jest.mock("@/components/org-admin/project-locations-dialog", () => ({
  ProjectLocationsDialog: () => null,
}));
jest.mock("@/components/org-admin/subscription-tab", () => ({
  SubscriptionTab: () => null,
}));
jest.mock("@/components/members/MemberAccessDialog", () => ({
  MemberAccessDialog: (props: { open: boolean }) => {
    mockDialogProps = props as unknown as typeof mockDialogProps;
    return props.open ? <p>Invitation dialog</p> : null;
  },
}));
jest.mock("@/components/sre/private-agents/private-agents-admin-view", () => ({
  PrivateAgentsAdminView: () => null,
}));
jest.mock("@/components/sre/connectors/connector-admin-view", () => ({
  ConnectorAdminView: ({ onOpenSavedQueries }: { onOpenSavedQueries?: () => void }) => (
    <div>
      <p>Connector management</p>
      <button type="button" onClick={onOpenSavedQueries}>
        Open saved queries
      </button>
    </div>
  ),
}));
jest.mock("@/components/sre/connectors/diagnostic-queries-admin-view", () => ({
  DiagnosticQueriesAdminView: () => <p>Saved query management</p>,
}));

const mockFetch = jest.fn();

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = () => (
    <QueryClientProvider client={queryClient}>
      <OrgAdminDashboard />
    </QueryClientProvider>
  );
  const result = render(ui());
  return { ...result, rerenderPage: () => result.rerender(ui()) };
}

beforeEach(() => {
  mockProjectId = "project-1";
  mockOrgDetails = loadedOrgDetails;
  mockOrgMembers = loadedOrgMembers;
  mockOrgProjects = loadedOrgProjects;
  loadedOrgMembers.refetch.mockClear();
  loadedOrgProjects.refetch.mockClear();
  mockReplace.mockClear();
  mockFetch.mockReset();
  mockSearchParams = new URLSearchParams("tab=integrations");
  global.fetch = mockFetch;
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      success: true,
      status: null,
      connectors: [],
      setupOptions: { connectors: [], services: [], privateAgents: [] },
      bindings: [],
      bindingSetupOptions: {
        notificationProviders: [],
        connectors: [],
        services: [],
      },
      queries: [],
    }),
  });
});

it("opens the invitation dialog from Transfer ownership on another tab", async () => {
  mockSearchParams = new URLSearchParams();
  renderPage();
  fireEvent.keyDown(screen.getByRole("button", { name: "Organization actions" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Transfer ownership" }));
  fireEvent.click(await screen.findByRole("button", { name: "Invite member" }));
  expect(await screen.findByText("Invitation dialog")).toBeInTheDocument();
});

it("loads saved queries only when their dialog is opened", async () => {
  renderPage();
  await screen.findByText("Connector management");
  expect(screen.getByRole("tab", { name: "Integrations" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Private Agents" })).toBeInTheDocument();
  expect(screen.queryByText("Saved query management")).not.toBeInTheDocument();
  expect(mockFetch).not.toHaveBeenCalledWith(
    "/api/sre/diagnostic-recipes",
    expect.anything(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open saved queries" }));
  expect(mockReplace).toHaveBeenCalledWith(
    "/org-admin?tab=integrations&section=saved-queries",
    { scroll: false },
  );
  expect(
    await screen.findByRole("dialog", { name: "Saved queries" }),
  ).toBeInTheDocument();
  await screen.findByText("Saved query management");
  expect(mockFetch).toHaveBeenCalledWith(
    "/api/sre/diagnostic-recipes",
    expect.anything(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(
      screen.queryByText("Saved query management"),
    ).not.toBeInTheDocument(),
  );
  expect(mockReplace).toHaveBeenLastCalledWith("/org-admin?tab=integrations", {
    scroll: false,
  });
});

it.each(["diagnostic-recipes", "runbooks"])(
  "preserves legacy %s deep links",
  async (tab) => {
    mockSearchParams = new URLSearchParams(`tab=${tab}`);
    renderPage();
    await screen.findByText("Saved query management");
    expect(screen.getByRole("tab", { name: "Integrations", hidden: true })).toHaveAttribute(
      "data-state",
      "active",
    );
    expect(mockReplace).toHaveBeenCalledWith(
      "/org-admin?tab=integrations&section=saved-queries",
      { scroll: false },
    );
  },
);

it("opens the section from its canonical URL and clears it when changing tabs", async () => {
  mockSearchParams = new URLSearchParams(
    "tab=integrations&section=saved-queries",
  );
  renderPage();
  await screen.findByText("Saved query management");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Projects", hidden: true }), {
    button: 0,
    ctrlKey: false,
  });
  await waitFor(() =>
    expect(mockReplace).toHaveBeenLastCalledWith("/org-admin", {
      scroll: false,
    }),
  );
  expect(screen.queryByText("Saved query management")).not.toBeInTheDocument();
});

it("drops the previous project's connectors until the new ones load", async () => {
  const { rerenderPage } = renderPage();
  await screen.findByText("Connector management");

  let release: (value: unknown) => void = () => {};
  mockFetch.mockImplementationOnce(
    () => new Promise((resolve) => { release = resolve; }),
  );
  mockProjectId = "project-2";
  rerenderPage();

  expect(await screen.findByText("Loading integrations...")).toBeInTheDocument();
  expect(screen.queryByText("Connector management")).not.toBeInTheDocument();
  release({
    ok: true,
    json: async () => ({
      success: true, status: null, connectors: [],
      setupOptions: { connectors: [], services: [], privateAgents: [] },
      bindings: [],
      bindingSetupOptions: { notificationProviders: [], connectors: [], services: [] },
    }),
  });
  await screen.findByText("Connector management");
});

it("reloads integrations when the project changes", async () => {
  const { rerenderPage } = renderPage();
  await screen.findByText("Connector management");
  const integrationCalls = () =>
    mockFetch.mock.calls.filter(([url]) => url === "/api/sre/integrations").length;
  expect(integrationCalls()).toBe(1);

  mockProjectId = "project-2";
  rerenderPage();

  await waitFor(() => expect(integrationCalls()).toBe(2));
  await screen.findByText("Connector management");
});

it("says why the organization did not load and offers a retry", () => {
  mockOrgDetails = { ...loadedOrgDetails, details: null, error: new Error("Internal server error") };
  renderPage();
  expect(screen.getByRole("alert")).toHaveTextContent("Internal server error");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(mockRefetchDetails).toHaveBeenCalledTimes(1);
});

it("says the members did not load instead of showing an empty table, and offers a retry", () => {
  mockSearchParams = new URLSearchParams("tab=members");
  mockOrgMembers = failedOrgMembers;
  renderPage();
  expect(screen.getByRole("alert")).toHaveTextContent("Failed to load members");
  expect(screen.queryByText("Members table")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(loadedOrgMembers.refetch).toHaveBeenCalledTimes(1);
});

it("says why an owner has no actions on the other tabs when the members request fails", () => {
  mockSearchParams = new URLSearchParams("tab=projects");
  mockOrgMembers = failedOrgMembers;
  renderPage();
  expect(screen.getByText("Projects table")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Could not load your role");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(loadedOrgMembers.refetch).toHaveBeenCalledTimes(1);
});

it("says the projects did not load and offers a retry", () => {
  mockSearchParams = new URLSearchParams("tab=projects");
  mockOrgProjects = { ...loadedOrgProjects, error: new Error("Failed to fetch organization projects") };
  renderPage();
  expect(screen.getByRole("alert")).toHaveTextContent("Failed to load projects");
  expect(screen.queryByText("Projects table")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(loadedOrgProjects.refetch).toHaveBeenCalledTimes(1);
});

it.each([["members", "Members table"], ["projects", "Projects table"]])(
  "keeps the loaded %s when a later refresh fails",
  (tab, table) => {
    mockSearchParams = new URLSearchParams(`tab=${tab}`);
    mockOrgMembers = { ...loadedOrgMembers, error: new Error("offline") };
    mockOrgProjects = { ...loadedOrgProjects, projects: [{ id: "project-1", name: "Default" }], error: new Error("offline") };
    renderPage();
    expect(screen.getByText(table)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

it("tells the invite dialog what the server answered for an address", async () => {
  mockSearchParams = new URLSearchParams("tab=members");
  renderPage();
  await screen.findByText("Members table");
  const answer = (status: number, body: object, headers = new Headers()) =>
    mockFetch.mockResolvedValueOnce({ status, headers, json: async () => body });

  answer(429, { error: "Rate limit exceeded." }, new Headers({ "Retry-After": "120" }));
  await expect(mockDialogProps.onSubmit({ email: "a@x.com" })).resolves.toEqual({ error: "Rate limit exceeded.", status: 429, retryAfter: 120 });
  answer(200, { success: true, data: { emailSent: false, inviteLink: "https://app.example.com/invite/1" } });
  await expect(mockDialogProps.onSubmit({ email: "a@x.com" })).resolves.toEqual({ inviteLink: "https://app.example.com/invite/1" });
});

it("sends the organization the invite dialog was opened for, and re-reads the lists when an invitation may have changed them", async () => {
  mockSearchParams = new URLSearchParams("tab=members");
  const invalidate = jest.spyOn(QueryClient.prototype, "invalidateQueries");
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Open invite" }));
  const seatReads = () => invalidate.mock.calls.filter(([filter]) => filter?.queryKey?.[0] === "invite-seats").length;

  mockFetch.mockResolvedValueOnce({ status: 409, headers: new Headers(), json: async () => ({ error: "Changed.", code: "organization_changed" }) });
  await expect(mockDialogProps.onSubmit({ email: "a@x.com" })).resolves.toEqual({ error: "Changed.", status: 409, code: "organization_changed" });
  expect(JSON.parse(mockFetch.mock.calls.at(-1)![1].body).organizationId).toBe("org-1");
  expect(seatReads()).toBe(1);

  mockInvalidateMembers.mockClear();
  mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await expect(mockDialogProps.onSubmit({ email: "a@x.com" })).rejects.toThrow("Failed to fetch");
  expect(mockInvalidateMembers).toHaveBeenCalled();
  expect(seatReads()).toBe(2);

  // A 500 can come after the invitation was saved; a 503 cannot.
  mockInvalidateMembers.mockClear();
  mockFetch.mockResolvedValueOnce({ status: 500, headers: new Headers(), json: async () => ({ error: "Failed to send invitation" }) });
  await expect(mockDialogProps.onSubmit({ email: "a@x.com" })).rejects.toThrow("Failed to send invitation");
  expect(mockInvalidateMembers).toHaveBeenCalled();
  mockFetch.mockResolvedValueOnce({ status: 503, headers: new Headers(), json: async () => ({ error: "Busy." }) });
  await expect(mockDialogProps.onSubmit({ email: "a@x.com" })).resolves.toMatchObject({ error: "Busy.", status: 503 });
  invalidate.mockRestore();
});
