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
const loadedOrgDetails = { details: { id: "org-1", name: "Test organization" }, isLoading: false, error: null, refetch: mockRefetchDetails };
let mockOrgDetails: Omit<typeof loadedOrgDetails, "details" | "error"> & { details: { id: string; name: string } | null; error: Error | null } = loadedOrgDetails;
let mockProjectId = "project-1";
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ projectId: mockProjectId }),
}));
jest.mock("@/hooks/use-organization", () => ({
  useOrgDetails: () => mockOrgDetails,
  useOrgMembers: () => ({
    members: [],
    invitations: [],
    currentUserRole: "org_owner",
    isLoading: false,
  }),
  useOrgProjects: () => ({ projects: [], isLoading: false }),
  useOrgDataInvalidation: () => ({
    invalidateStats: jest.fn(),
    invalidateMembers: jest.fn(),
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
  MembersTable: () => null,
}));
jest.mock("@/components/org-admin/projects-table", () => ({
  ProjectsTable: () => null,
}));
jest.mock("@/components/org-admin/project-locations-dialog", () => ({
  ProjectLocationsDialog: () => null,
}));
jest.mock("@/components/org-admin/subscription-tab", () => ({
  SubscriptionTab: () => null,
}));
jest.mock("@/components/members/MemberAccessDialog", () => ({
  MemberAccessDialog: ({ open }: { open: boolean }) => (open ? <p>Invitation dialog</p> : null),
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
