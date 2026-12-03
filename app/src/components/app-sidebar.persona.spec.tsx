import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockPersona: string | null = null;
let mockSetup: unknown = undefined;
let mockSetupOn = true;
jest.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => ({ isAdmin: false, isOrgAdmin: false, isLoading: false }) }));
jest.mock("@/hooks/use-project-setup", () => ({
  useUserPreferences: () => ({ data: mockPersona ? { persona: mockPersona, seen: true } : undefined }),
  useProjectSetupSummary: (id: string | null) => ({ data: id ? mockSetup : undefined }),
}));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ setupFeatures: { setup: mockSetupOn } }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: () => ({ currentProject: { id: "p1" } }) }));
jest.mock("@/components/project-switcher", () => ({ ProjectSwitcher: () => null }));
jest.mock("@/components/impersonation-card", () => ({ ImpersonationCard: () => null }));
let mockPath = "/";
jest.mock("next/navigation", () => ({ usePathname: () => mockPath }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
jest.mock("@/components/ui/sidebar", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Sidebar: Pass, SidebarContent: Pass, SidebarFooter: Pass, SidebarGroup: Pass, SidebarHeader: Pass,
    SidebarMenu: Pass, SidebarMenuButton: Pass, SidebarMenuItem: Pass, SidebarRail: () => null,
  };
});
jest.mock("@/components/nav-main", () => ({
  isCurrentRoute: (path: string, url: string) => path === url || path.startsWith(`${url}/`),
  NavMain: ({ groupLabel, items, collapsible, defaultOpen }: { groupLabel: string; items: Array<{ title: string; badge?: string }>; collapsible?: boolean; defaultOpen?: boolean }) => (
    <section data-testid={`group-${groupLabel || "ungrouped"}`} data-collapsible={String(!!collapsible)} data-open={String(defaultOpen)}>
      {items.map((i) => <span key={i.title}>{i.title}{i.badge}</span>)}
    </section>
  ),
}));

import { AppSidebar } from "./app-sidebar";

const setupData = (status: string, projectEmpty = false) => ({ status, done: 2, total: 8, projectEmpty });
const renderSidebar = () =>
  render(<QueryClientProvider client={new QueryClient()}><AppSidebar /></QueryClientProvider>);
const labels = () => screen.getAllByTestId(/^group-(?!ungrouped)/).map((g) => g.getAttribute("data-testid")!.slice(6)).slice(0, 4);
const open = (label: string) => screen.getByTestId(`group-${label}`).getAttribute("data-open");

beforeEach(() => { mockPath = "/"; mockPersona = null; mockSetup = undefined; mockSetupOn = true; });

describe("AppSidebar persona layout", () => {
  it.each([
    ["sre", ["Respond", "Monitor", "Communicate", "Automate"], "Respond"],
    ["qa", ["Automate", "Communicate", "Respond", "Monitor"], "Automate"],
    ["developer", ["Automate", "Monitor", "Respond", "Communicate"], "Automate"],
  ])("orders groups for %s and expands only one", (persona, order, expanded) => {
    mockPersona = persona;
    renderSidebar();
    expect(labels()).toEqual(order);
    for (const g of order) {
      expect(open(g)).toBe(String(g === expanded));
      expect(screen.getByTestId(`group-${g}`)).toHaveAttribute("data-collapsible", "true");
    }
  });

  it("leader keeps today's order, all open", () => {
    mockPersona = "leader";
    renderSidebar();
    expect(labels()).toEqual(["Monitor", "Automate", "Respond", "Communicate"]);
    expect(open("Monitor")).toBe("true");
  });

  it("renders today's sidebar with no persona", () => {
    renderSidebar();
    expect(labels()).toEqual(["Monitor", "Automate", "Respond", "Communicate"]);
    // Dashboard sits above the groups with or without a persona.
    expect(screen.getAllByTestId("group-ungrouped")[0]).toHaveTextContent("Dashboard");
    expect(screen.getByTestId("group-Respond").textContent).toMatch(/^Incidents/);
    expect(screen.getByTestId("group-Advanced").textContent).toBe("RequirementsVariablesServices");
    expect(screen.getByTestId("group-Advanced")).toHaveAttribute("data-collapsible", "true");
    expect(open("Advanced")).toBe("false");
    expect(screen.getByTestId("group-Respond")).toHaveAttribute("data-collapsible", "false");
    expect(screen.getAllByTestId("group-ungrouped")).toHaveLength(2); // Dashboard on top, Docs at the bottom
  });

  it("opens Advanced when the current page is inside it", () => {
    mockPath = "/services/abc";
    renderSidebar();
    expect(open("Advanced")).toBe("true");
  });

  it("keeps Dashboard visible outside the folded groups when a persona is set", () => {
    mockPersona = "qa";
    renderSidebar();
    expect(screen.getAllByTestId("group-ungrouped")[0]).toHaveTextContent("Dashboard");
    expect(screen.getByTestId("group-Respond").textContent).not.toContain("Dashboard");
  });
});

describe("AppSidebar project setup entry", () => {
  it("shows the progress badge while setup is open", () => {
    mockSetup = setupData("in_progress");
    renderSidebar();
    expect(screen.getByText("Project setup2/8")).toBeInTheDocument();
  });

  it.each(["completed", "dismissed"])("hides the entry when %s", (status) => {
    mockSetup = setupData(status);
    renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
  });

  it("hides the entry while loading or when the feature is off", () => {
    renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
  });

  it("hides an untouched entry on a project that already has data, and shows it on an empty one", () => {
    mockSetup = setupData("not_started", false);
    const { unmount } = renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
    unmount();
    mockSetup = setupData("not_started", true);
    renderSidebar();
    expect(screen.getByText("Project setup2/8")).toBeInTheDocument();
  });

  it("hides the entry when the feature is off", () => {
    mockSetup = setupData("not_started");
    mockSetupOn = false;
    renderSidebar();
    expect(screen.queryByText(/Project setup/)).toBeNull();
  });
});
