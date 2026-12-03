import { render, screen, within } from "@testing-library/react";

let mockStatus = { isAdmin: false, isOrgAdmin: true, isLoading: false };
jest.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => mockStatus }));
jest.mock("@/components/project-switcher", () => ({ ProjectSwitcher: () => null }));
jest.mock("@/components/impersonation-card", () => ({ ImpersonationCard: () => null }));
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
// Render each NavMain as a labelled region listing its top-level item titles.
jest.mock("@/components/nav-main", () => ({
  isCurrentRoute: (path: string, url: string) => path === url || path.startsWith(`${url}/`),
  NavMain: ({ groupLabel, items }: { groupLabel: string; items: Array<{ title: string }> }) => (
    <section data-testid={`group-${groupLabel || "ungrouped"}`}>
      {items.map((i) => <span key={i.title}>{i.title}</span>)}
    </section>
  ),
}));

import { AppSidebar } from "./app-sidebar";

describe("AppSidebar", () => {
  beforeEach(() => { mockStatus = { isAdmin: false, isOrgAdmin: true, isLoading: false }; });

  it("puts Dashboard above every group, then Monitor, Automate, Respond (Incidents first) and Communicate", () => {
    render(<AppSidebar />);
    const groups = screen.getAllByTestId(/^group-/);
    expect(groups[0]).toHaveAttribute("data-testid", "group-ungrouped");
    expect(groups[0].textContent).toMatch(/^Dashboard/);
    expect(groups[1]).toHaveAttribute("data-testid", "group-Monitor");
    expect(groups[1].textContent).toBe("Monitors");
    expect(groups[2]).toHaveAttribute("data-testid", "group-Automate");
    expect(groups[2].textContent).toBe("TestsJobsRuns");
    expect(groups[3]).toHaveAttribute("data-testid", "group-Respond");
    expect(groups[3].textContent).toMatch(/^Incidents/);
    expect(groups[4]).toHaveAttribute("data-testid", "group-Communicate");
    expect(groups[4].textContent).toBe("Status PagesNotifications");
    expect(groups[5]).toHaveAttribute("data-testid", "group-Advanced");
    expect(screen.queryByText("Alerts")).toBeNull();
  });

  it("labels the org settings entry Organization, with no bare Admin item", () => {
    render(<AppSidebar />);
    const settings = screen.getByTestId("group-Settings");
    expect(within(settings).getByText("Organization")).toBeInTheDocument();
    expect(screen.queryByText("Admin")).toBeNull();
  });
});
