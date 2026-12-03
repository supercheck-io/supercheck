import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockPersona: string | null = null;
let mockSetup: unknown = undefined;
let mockSetupOn = true;
let mockBadges = { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };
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
  };
});
type StubItem = { title: string; badge?: string; count?: { value: number; kind: string; label: string } };
jest.mock("@/components/nav-main", () => ({
  NavMain: ({ groupLabel, items, collapsible, defaultOpen }: { groupLabel: string; items: StubItem[]; collapsible?: boolean; defaultOpen?: boolean }) => (
    <section data-testid={`group-${groupLabel || "ungrouped"}`} data-collapsible={String(!!collapsible)} data-open={String(defaultOpen)}>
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

describe("AppSidebar persona layout", () => {
  it.each([
    ["sre", ["Respond", "Check", "Communicate"], "Respond"],
    ["qa", ["Check", "Communicate", "Respond"], "Check"],
    ["developer", ["Check", "Respond", "Communicate"], "Check"],
  ])("orders groups for %s and expands only one", (persona, order, expanded) => {
    mockPersona = persona;
    renderSidebar();
    expect(labels()).toEqual(order);
    for (const g of order) expect(open(g)).toBe(String(g === expanded));
  });

  it("leader keeps the default order, all open", () => {
    mockPersona = "leader";
    renderSidebar();
    expect(labels()).toEqual(["Check", "Respond", "Communicate"]);
    expect(open("Communicate")).toBe("true");
  });

  it("renders the default sidebar with no persona: every group foldable, More folded", () => {
    renderSidebar();
    expect(labels()).toEqual(["Check", "Respond", "Communicate"]);
    for (const g of ["Check", "Respond", "Communicate", "More"]) {
      expect(screen.getByTestId(`group-${g}`)).toHaveAttribute("data-collapsible", "true");
    }
    expect(open("Check")).toBe("true");
    expect(open("Respond")).toBe("true");
    expect(open("More")).toBe("false");
    expect(screen.getAllByTestId("group-ungrouped")[0]).toHaveTextContent("Dashboard");
  });
});

describe("AppSidebar on a new project", () => {
  it("folds Respond and Communicate until the project has something in it", () => {
    mockSetup = setupData("not_started", true);
    renderSidebar();
    expect(open("Check")).toBe("true");
    expect(open("Respond")).toBe("false");
    expect(open("Communicate")).toBe("false");
  });

  it("lets a persona's choice win over the new-project fold", () => {
    mockPersona = "sre";
    mockSetup = setupData("in_progress", true);
    renderSidebar();
    expect(open("Respond")).toBe("true");
    expect(open("Check")).toBe("false");
  });

  it("opens every group once the project has content", () => {
    mockSetup = setupData("in_progress", false);
    renderSidebar();
    expect(open("Respond")).toBe("true");
    expect(open("Communicate")).toBe("true");
  });
});

describe("AppSidebar counts", () => {
  it("passes monitors down, open incidents and active runs with readable labels", () => {
    mockBadges = { monitorsDown: 2, openIncidents: 1, activeRuns: 3 };
    renderSidebar();
    expect(screen.getByText("Monitors[alert:2:2 monitors down]")).toBeInTheDocument();
    expect(screen.getByText("Incidents[alert:1:1 open incident]")).toBeInTheDocument();
    expect(screen.getByText("Runs[active:3:3 runs running or queued]")).toBeInTheDocument();
  });

  it("uses singular and plural labels", () => {
    mockBadges = { monitorsDown: 1, openIncidents: 2, activeRuns: 1 };
    renderSidebar();
    expect(screen.getByText("Monitors[alert:1:1 monitor down]")).toBeInTheDocument();
    expect(screen.getByText("Incidents[alert:2:2 open incidents]")).toBeInTheDocument();
    expect(screen.getByText("Runs[active:1:1 run running or queued]")).toBeInTheDocument();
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
