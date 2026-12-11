import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockPersona: string | null = null;
let mockSetup: unknown = undefined;
let mockSetupOn = true;
let mockBadges = { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => ({ isAdmin: false, isOrgAdmin: false, isLoading: false }) }));
jest.mock("@/hooks/use-project-setup", () => ({
  useUserPreferences: () => ({ data: mockPersona ? { persona: mockPersona, seen: true } : undefined }),
  useProjectSetupSummary: (id: string | null) => ({ data: id ? mockSetup : undefined }),
}));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ setupFeatures: { setup: mockSetupOn } }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: () => ({ currentProject: { id: "p1" } }) }));
jest.mock("@/hooks/use-sidebar-badges", () => ({ useSidebarBadges: () => mockBadges }));
jest.mock("@/components/project-switcher", () => ({ ProjectSwitcher: () => null }));
jest.mock("@/components/impersonation-card", () => ({ ImpersonationCard: () => null }));
jest.mock("@/components/ui/command-search", () => ({ openCommandMenu: jest.fn() }));
jest.mock("@/components/sidebar-create-menu", () => ({ SidebarCreateMenu: () => null }));
jest.mock("@/components/ui/sidebar", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Sidebar: Pass, SidebarContent: Pass, SidebarFooter: Pass, SidebarGroup: Pass, SidebarHeader: Pass,
    SidebarMenu: Pass, SidebarMenuButton: Pass, SidebarMenuItem: Pass, SidebarRail: () => null, SidebarSeparator: () => null,
    useSidebar: () => ({ isMobile: false, setOpenMobile: jest.fn() }),
  };
});
type StubItem = { title: string; badge?: string; count?: { value: number; kind: string; label: string } };
jest.mock("@/components/nav-main", () => ({
  NavMain: ({ groupLabel, items, collapsible, defaultOpen }: { groupLabel: string; items: StubItem[]; collapsible?: boolean; defaultOpen?: boolean }) => (
    <section data-testid={`group-${groupLabel || "ungrouped"}`} data-collapsible={String(!!collapsible)} data-open={String(defaultOpen ?? true)}>
      {items.map((i) => (
        <span key={i.title}>
          {i.title}
          {i.badge}
          {i.count ? `[${i.count.kind}:${i.count.value}:${i.count.label}]` : ""}
        </span>
      ))}
    </section>
  ),
}));

import { AppSidebar } from "./app-sidebar";

const setupData = (status: string, projectEmpty = false) => ({ status, done: 2, total: 8, projectEmpty });
const renderSidebar = () =>
  render(<QueryClientProvider client={new QueryClient()}><AppSidebar /></QueryClientProvider>);
const labels = () => screen.getAllByTestId(/^group-(?!ungrouped|More|Settings)/).map((g) => g.getAttribute("data-testid")!.slice(6));
const open = (label: string) => screen.getByTestId(`group-${label}`).getAttribute("data-open");

beforeEach(() => {
  mockPersona = null; mockSetup = undefined; mockSetupOn = true;
  mockBadges = { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };
});

describe("AppSidebar layout", () => {
  it("shows Check, Respond and Communicate always open; only More folds", () => {
    renderSidebar();
    expect(labels()).toEqual(["Check", "Respond", "Communicate"]);
    for (const g of ["Check", "Respond", "Communicate"]) {
      expect(screen.getByTestId(`group-${g}`)).toHaveAttribute("data-collapsible", "false");
    }
    expect(screen.getByTestId("group-More")).toHaveAttribute("data-collapsible", "true");
    expect(open("Check")).toBe("true");
    expect(open("Respond")).toBe("true");
    expect(open("More")).toBe("false");
    expect(screen.getAllByTestId("group-ungrouped")[0]).toHaveTextContent("Dashboard");
  });
  it("keeps the same order and open groups whatever the focus or project state", () => {
    mockPersona = "sre";
    mockSetup = setupData("not_started", true);
    renderSidebar();
    expect(labels()).toEqual(["Check", "Respond", "Communicate"]);
    for (const g of ["Check", "Respond", "Communicate"]) expect(open(g)).toBe("true");
  });
});

describe("AppSidebar counts", () => {
  it("passes monitors down, open incidents and active runs with readable labels", () => {
    mockBadges = { monitorsDown: 2, openIncidents: 1, activeRuns: 3 };
    renderSidebar();
    expect(screen.getByText("Monitors[alert:2:2 monitors down]")).toBeInTheDocument();
    expect(screen.getByText("Incidents[alert:1:1 open incident]")).toBeInTheDocument();
    expect(screen.getByText("Runs[active:3:3 job runs running or queued]")).toBeInTheDocument();
  });

  it("uses singular and plural labels", () => {
    mockBadges = { monitorsDown: 1, openIncidents: 2, activeRuns: 1 };
    renderSidebar();
    expect(screen.getByText("Monitors[alert:1:1 monitor down]")).toBeInTheDocument();
    expect(screen.getByText("Incidents[alert:2:2 open incidents]")).toBeInTheDocument();
    expect(screen.getByText("Runs[active:1:1 job run running or queued]")).toBeInTheDocument();
  });
});

describe("AppSidebar project setup entry", () => {
  it("shows a progress badge while setup is open", () => {
    mockSetup = setupData("in_progress");
    renderSidebar();
    expect(screen.getByText("Project setup2/8")).toBeInTheDocument();
  });

  it.each(["completed", "dismissed"])("hides the entry when %s", (status) => {
    mockSetup = setupData(status);
    renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
  });

  it("shows not_started only on an empty project", () => {
    mockSetup = setupData("not_started", false);
    const { unmount } = renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
    unmount();
    mockSetup = setupData("not_started", true);
    renderSidebar();
    expect(screen.getByText("Project setup2/8")).toBeInTheDocument();
  });

  it("hides the entry when the setup feature is off", () => {
    mockSetupOn = false;
    mockSetup = setupData("in_progress");
    renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
  });
});
