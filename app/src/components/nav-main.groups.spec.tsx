import { fireEvent, render, screen } from "@testing-library/react";
import { ClipboardList, Globe, Target } from "lucide-react";

import { NavMain, type MenuItem } from "./nav-main";
import { SidebarProvider } from "@/components/ui/sidebar";

let mockPath = "/";
jest.mock("next/navigation", () => ({ usePathname: () => mockPath, useRouter: () => ({ prefetch: jest.fn() }) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: null }) }));
jest.mock("@/lib/prefetch-utils", () => ({ prefetchSidebarRoute: jest.fn() }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const more: MenuItem[] = [{ title: "Requirements", url: "/requirements", icon: Target }];
const toggle = () => screen.getByRole("button", { name: /toggle more/i });
const renderMore = () =>
  render(<SidebarProvider><NavMain groupLabel="More" items={more} collapsible defaultOpen={false} /></SidebarProvider>);

beforeEach(() => { mockPath = "/"; });

describe("folded groups", () => {
  it("stay folded elsewhere and open by themselves on one of their pages", () => {
    const { rerender } = renderMore();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    mockPath = "/requirements/r1";
    rerender(<SidebarProvider><NavMain groupLabel="More" items={more} collapsible defaultOpen={false} /></SidebarProvider>);
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  });

  it("respect a manual close until you navigate into the group again", () => {
    mockPath = "/requirements";
    const { rerender } = renderMore();
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    mockPath = "/";
    rerender(<SidebarProvider><NavMain groupLabel="More" items={more} collapsible defaultOpen={false} /></SidebarProvider>);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    mockPath = "/requirements";
    rerender(<SidebarProvider><NavMain groupLabel="More" items={more} collapsible defaultOpen={false} /></SidebarProvider>);
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  });
});

describe("counts", () => {
  const items: MenuItem[] = [
    { title: "Monitors", url: "/monitors", icon: Globe, count: { value: 2, kind: "alert", label: "2 monitors down" } },
    { title: "Runs", url: "/runs", icon: ClipboardList, count: { value: 1, kind: "active", label: "1 run running or queued" } },
    { title: "Tests", url: "/tests", icon: Globe, count: { value: 0, kind: "alert", label: "0 down" } },
  ];

  it("show the number with a spoken label and nothing at zero", () => {
    render(<SidebarProvider><NavMain groupLabel="Check" items={items} /></SidebarProvider>);
    expect(screen.getByRole("link", { name: "Monitors (2 monitors down)" })).toHaveTextContent("2");
    expect(screen.getByRole("link", { name: "Runs (1 run running or queued)" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Tests" })).toHaveTextContent(/^Tests$/);
  });

  it("use the failure colour for alerts and a spinner for activity", () => {
    render(<SidebarProvider><NavMain groupLabel="Check" items={items} /></SidebarProvider>);
    const alert = screen.getByRole("link", { name: /Monitors/ }).querySelector(".text-failure");
    expect(alert).toHaveTextContent("2");
    expect(screen.getByRole("link", { name: /Runs/ }).querySelector(".animate-spin")).not.toBeNull();
  });
});

describe("folded group with alerts", () => {
  it("shows the sum of alert counts on the folded label, and hides it once open", () => {
    const items: MenuItem[] = [
      { title: "Monitors", url: "/monitors", icon: Globe, count: { value: 3, kind: "alert", label: "3 monitors down" } },
      { title: "Runs", url: "/runs", icon: ClipboardList, count: { value: 2, kind: "active", label: "2 runs" } },
    ];
    render(<SidebarProvider><NavMain groupLabel="Check" items={items} collapsible defaultOpen={false} /></SidebarProvider>);
    const trigger = screen.getByRole("button", { name: /toggle check/i });
    expect(trigger).toHaveTextContent("3need attention");
    fireEvent.click(trigger);
    expect(trigger).not.toHaveTextContent("need attention");
  });
});
