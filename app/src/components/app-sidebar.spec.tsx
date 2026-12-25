import { fireEvent, render, screen, within } from "@testing-library/react";

let mockSession: { user?: { role?: string; twoFactorEnabled?: boolean } } | null = null;
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: mockSession }) }));
let mockStatus = { isAdmin: false, isOrgAdmin: true, isLoading: false };
const mockOpenCommandMenu = jest.fn();
jest.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => mockStatus }));
jest.mock("@/components/project-switcher", () => ({ ProjectSwitcher: () => null }));
jest.mock("@/components/impersonation-card", () => ({ ImpersonationCard: () => null }));
jest.mock("@/components/ui/command-search", () => ({ openCommandMenu: () => mockOpenCommandMenu() }));
jest.mock("@/components/sidebar-help-menu", () => ({ SidebarHelpMenu: () => <button data-testid="help-menu">Help</button> }));
jest.mock("@/components/sidebar-create-menu", () => ({
  SidebarCreateMenu: ({ capabilities }: { capabilities?: object }) => (
    <button data-testid="create-menu" data-capabilities={JSON.stringify(capabilities ?? null)}>Create</button>
  ),
}));
const mockSidebar = { isMobile: false, setOpenMobile: jest.fn() };
jest.mock("@/components/ui/sidebar", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    // Like the mobile Sheet, the mock drops any props passed to Sidebar itself.
    Sidebar: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    useSidebar: () => mockSidebar,
    SidebarContent: Pass, SidebarFooter: Pass, SidebarGroup: Pass, SidebarHeader: Pass,
    SidebarMenu: Pass, SidebarMenuItem: Pass, SidebarRail: () => null, SidebarSeparator: () => null,
    SidebarMenuButton: ({ children, onClick, tooltip }: { children?: React.ReactNode; onClick?: () => void; tooltip?: string }) => (
      <button onClick={onClick} data-tooltip={tooltip}>{children}</button>
    ),
  };
});
// Top-level stub: the real NavMain needs a QueryClient and project context.
jest.mock("@/components/nav-main", () => ({
  NavMain: ({ groupLabel, items }: { groupLabel: string; items: Array<{ title: string }> }) => (
    <section data-testid={`group-${groupLabel || "ungrouped"}`}>
      {items.map((i) => <a key={i.title} href="#">{i.title}</a>)}
    </section>
  ),
}));

import { AppSidebar } from "./app-sidebar";
import { ShellBootstrapProvider } from "./shell-bootstrap";

const groups = () => screen.getAllByTestId(/^group-/).map((g) => g.getAttribute("data-testid")!.slice(6));

describe("AppSidebar", () => {
  beforeEach(() => {
    mockStatus = { isAdmin: false, isOrgAdmin: true, isLoading: false };
    mockSession = null;
    mockOpenCommandMenu.mockClear();
  });

  it("puts Dashboard on top, then Check, Respond, Communicate, a More group, Settings and the Help menu", () => {
    render(<AppSidebar />);
    expect(groups()).toEqual(["ungrouped", "Check", "Respond", "Communicate", "More", "Settings"]);
    expect(screen.getAllByTestId("group-ungrouped")[0].textContent).toBe("Dashboard");
    expect(screen.getByTestId("group-Check").textContent).toBe("MonitorsTestsJobsRuns");
    expect(screen.getByTestId("group-Respond").textContent).toBe("IncidentsCopilot");
    expect(screen.getByTestId("group-Communicate").textContent).toBe("Status PagesNotifications");
    expect(screen.getByTestId("group-More").textContent).toBe("ServicesRequirementsVariables");
    expect(screen.getAllByTestId("help-menu")).toHaveLength(1);
  });

  it("lists On-call only while the organization has the beta", () => {
    render(<ShellBootstrapProvider value={{ userId: "u-1", readAt: 0, onCall: true }}><AppSidebar /></ShellBootstrapProvider>);
    expect(screen.getByTestId("group-Respond").textContent).toBe("IncidentsOn-callCopilot");
  });

  it("has one Create menu (gated by the given capabilities) and no per-group Create entries", () => {
    render(<AppSidebar createCapabilities={{ canDeclareIncidents: true }} />);
    expect(screen.getAllByTestId("create-menu")).toHaveLength(1);
    expect(screen.getByTestId("create-menu")).toHaveAttribute("data-capabilities", '{"canDeclareIncidents":true}');
    expect(screen.queryByText("Quick Create")).toBeNull();
  });

  it("opens the command palette from the Search entry", () => {
    render(<AppSidebar />);
    fireEvent.click(screen.getByRole("button", { name: /Search/ }));
    expect(mockOpenCommandMenu).toHaveBeenCalledTimes(1);
  });

  it("closes the mobile sheet when a link is followed, but not for other buttons", () => {
    mockSidebar.isMobile = true;
    mockSidebar.setOpenMobile.mockClear();
    try {
      render(<AppSidebar />);
      fireEvent.click(screen.getByRole("button", { name: /Search/ }));
      expect(mockSidebar.setOpenMobile).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Monitors"));
      expect(mockSidebar.setOpenMobile).toHaveBeenCalledWith(false);
    } finally {
      mockSidebar.isMobile = false;
    }
  });

  it("labels the org settings entry Organization, with no bare Admin item", () => {
    render(<AppSidebar />);
    const settings = screen.getByTestId("group-Settings");
    expect(within(settings).getByText("Organization")).toBeInTheDocument();
    expect(screen.queryByText("Admin")).toBeNull();
  });

  it("shows no Settings group to members who are not admins", () => {
    mockStatus = { isAdmin: false, isOrgAdmin: false, isLoading: false };
    render(<AppSidebar />);
    expect(screen.queryByTestId("group-Settings")).toBeNull();
  });

  it("keeps the Super Admin link for a super admin without two-factor, so the notice is reachable", () => {
    mockStatus = { isAdmin: false, isOrgAdmin: false, isLoading: false };
    mockSession = { user: { role: "super_admin", twoFactorEnabled: false } };
    render(<AppSidebar />);
    expect(within(screen.getByTestId("group-Settings")).getByText("Super Admin")).toBeInTheDocument();
  });

  it("shows no Super Admin link to a plain member or a super admin with two-factor but no power", () => {
    mockStatus = { isAdmin: false, isOrgAdmin: false, isLoading: false };
    mockSession = { user: { role: "project_viewer", twoFactorEnabled: false } };
    const { unmount } = render(<AppSidebar />);
    expect(screen.queryByText("Super Admin")).toBeNull();
    unmount();
    mockSession = { user: { role: "super_admin", twoFactorEnabled: true } };
    render(<AppSidebar />);
    expect(screen.queryByText("Super Admin")).toBeNull();
  });
});
