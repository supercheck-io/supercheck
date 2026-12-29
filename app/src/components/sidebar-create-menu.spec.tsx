import { fireEvent, render, screen } from "@testing-library/react";

import { SidebarCreateMenu } from "./sidebar-create-menu";
import { SidebarProvider } from "@/components/ui/sidebar";
import { createActionsFor } from "@/lib/create-actions";

let mockMobile = false;
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockMobile }));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));

const CONTENT = { canCreateTests: true, canCreateJobs: true, canCreateMonitors: true, canCreateStatusPages: true, canCreateVariables: true, canCreateNotifications: true };
const open = (capabilities: Record<string, boolean> = CONTENT) => {
  render(<SidebarProvider><SidebarCreateMenu capabilities={capabilities} /></SidebarProvider>);
  // Radix opens dropdowns on pointerdown/keyboard, not click.
  fireEvent.keyDown(screen.getByRole("button", { name: "Create" }), { key: "Enter" });
};
const openSub = (name: string) => fireEvent.keyDown(screen.getByRole("menuitem", { name }), { key: "ArrowRight" });

beforeEach(() => { mockMobile = false; });

describe("SidebarCreateMenu", () => {
  it("groups the menu like the sidebar and ends with All options", () => {
    open({ ...CONTENT, canDeclareIncidents: true, canScheduleMaintenance: true, canCreateOnCallSchedules: true });
    expect(screen.getByRole("menuitem", { name: "On-call schedule" })).toHaveAttribute("href", "/on-call?tab=schedules&new=1");
    expect(screen.getAllByRole("group").map((g) => g.querySelector("[data-slot=dropdown-menu-label]")?.textContent))
      .toEqual(["Check", "Respond", "Communicate"]);
    for (const name of ["Monitor", "Test", "Job", "Declare incident", "Schedule maintenance", "Status Page", "Notification channel"]) {
      expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("menuitem", { name: "All options" })).toHaveAttribute("href", "/create");
  });

  it("lists every monitor type from the shared registry in the Monitor submenu", async () => {
    open();
    openSub("Monitor");
    for (const action of createActionsFor("monitors")) {
      expect(await screen.findByRole("menuitem", { name: action.title })).toHaveAttribute("href", action.url);
    }
  });

  it("hides actions the user may not take, and a section left empty", () => {
    open(CONTENT);
    expect(screen.queryByRole("menuitem", { name: "Declare incident" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Schedule maintenance" })).toBeNull();
    expect(screen.getAllByRole("group").map((g) => g.querySelector("[data-slot=dropdown-menu-label]")?.textContent))
      .toEqual(["Check", "Communicate"]);
  });

  it("shows a viewer no Create button", () => {
    render(<SidebarProvider><SidebarCreateMenu capabilities={{}} /></SidebarProvider>);
    expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
  });

  it("keeps Create for actions that live only on All options", () => {
    open({ canCreateVariables: true });
    expect(screen.getByRole("menuitem", { name: "All options" })).toBeInTheDocument();
  });
});
