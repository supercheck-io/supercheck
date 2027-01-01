import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render as renderPlain, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";

import { CommandSearch, COMMAND_NAV_SECTIONS, openCommandMenu } from "./command-search";
import { useLeavePageDialog } from "@/components/shared/leave-page-dialog";
import { CREATE_ACTIONS, CREATE_GROUPS, createActionsFor } from "@/lib/create-actions";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";

const mockAdmin = { isAdmin: true, isOrgAdmin: true };
jest.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => mockAdmin }));
let mockMcpEnabled = true;
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isMcpEnabled: mockMcpEnabled }) }));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
const mockSetOpenMobile = jest.fn();
jest.mock("@/components/ui/sidebar", () => ({ useSidebar: () => ({ setOpenMobile: mockSetOpenMobile }) }));
Element.prototype.scrollIntoView = jest.fn();
const queryClient = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
const render = (ui: ReactElement) => renderPlain(ui, { wrapper });

const all = {
  canInvestigateSre: true,
  canCreateProjects: true,
  canInviteMembers: true,
  canCreateCliTokens: true,
  canCreateSreServices: true,
  canConfigureSreConnectors: true,
  canDeclareIncidents: true,
  canScheduleMaintenance: true,
  canCreateTests: true,
  canCreateJobs: true,
  canCreateMonitors: true,
  canCreateStatusPages: true,
  canCreateVariables: true,
  canCreateNotifications: true,
  canCreateOnCallSchedules: true,
};

function openPalette(props: Parameters<typeof CommandSearch>[0]) {
  render(<CommandSearch {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /open command menu/i }));
  return Array.from(document.querySelectorAll("[cmdk-group]")).map((group) => ({
    heading: group.querySelector("[cmdk-group-heading]")?.textContent ?? "",
    items: Array.from(group.querySelectorAll("[cmdk-item]")).map((item) => ({
      title: item.textContent!,
      iconClass: item.querySelector("svg")?.getAttribute("class") ?? "",
    })),
  }));
}

describe("command palette", () => {
  beforeEach(() => {
    Object.assign(mockAdmin, { isAdmin: true, isOrgAdmin: true });
    mockMcpEnabled = true;
  });

  it("orders groups like the sidebar (Command Center first, unlabelled), then Create in the same order", () => {
    const sidebar = [...readFileSync(join(__dirname, "../app-sidebar.tsx"), "utf8").matchAll(/groupLabel="(\w+)"/g)].map((m) => m[1]);
    const groups = openPalette(all);
    expect(groups[0]).toEqual({ heading: "", items: [expect.objectContaining({ title: "Command Center" })] });
    expect(groups.slice(1).map((g) => g.heading)).toEqual([...sidebar, ...CREATE_GROUPS.map((g) => g.heading)]);
    expect(sidebar).toEqual(["Check", "Respond", "Communicate", "More", "Settings"]);
  });

  it("opens from the sidebar Search entry with a navigation-only placeholder", () => {
    render(<CommandSearch />);
    expect(document.querySelector("[cmdk-input]")).toBeNull();
    act(() => openCommandMenu());
    expect(screen.getByPlaceholderText("Jump to a page or action...")).toBeInTheDocument();
  });

  it("closes the mobile sidebar sheet when a selection navigates", () => {
    mockSetOpenMobile.mockClear();
    openPalette(all);
    expect(mockSetOpenMobile).not.toHaveBeenCalled();
    fireEvent.click(Array.from(document.querySelectorAll("[cmdk-item]")).find((item) => item.textContent === "Command Center")!);
    expect(mockSetOpenMobile).toHaveBeenCalledWith(false);
  });

  it("shows every destination and create action once with its registry icon colour", () => {
    const groups = openPalette(all);
    const titles = groups.flatMap((g) => g.items.map((i) => `${g.heading}/${i.title}`));
    expect(new Set(titles).size).toBe(titles.length);

    for (const section of COMMAND_NAV_SECTIONS) {
      const group = groups.find((g) => g.heading === section.heading)!;
      expect(group.items.map((i) => i.title)).toEqual(section.items.map(({ id }) => NAV[id].title));
      for (const { id } of section.items) {
        expect(group.items.find((i) => i.title === NAV[id].title)!.iconClass).toContain(AREA_TEXT[NAV[id].tone]);
      }
    }
    for (const { id, heading } of CREATE_GROUPS) {
      const group = groups.find((g) => g.heading === heading)!;
      expect(group.items.map((i) => i.title)).toEqual(createActionsFor(id).map((a) => a.title));
      for (const action of createActionsFor(id)) {
        const item = group.items.find((i) => i.title === action.title)!;
        // Brand marks keep their own colour; everything else carries the registry class.
        if (action.text) expect(item.iconClass).toContain(action.text);
      }
    }
    expect(CREATE_ACTIONS.length).toBeGreaterThan(0);
  });

  it("hides gated entries from users who cannot use them", () => {
    Object.assign(mockAdmin, { isAdmin: false, isOrgAdmin: false });
    mockMcpEnabled = false;
    const groups = openPalette({});
    const titles = groups.flatMap((g) => g.items.map((i) => i.title));
    // A viewer: no create actions at all, content included.
    for (const hidden of ["Super Admin", "Organization", "Connected apps", "Integrations", "Project", "Member", "CLI Token", "Service", "Private Agent", "Browser Test", "Playwright Job", "HTTP Monitor", "Status Page", "Secret"]) {
      expect(titles).not.toContain(hidden);
    }
    // Every Settings entry needs an admin, MCP or project role.
    expect(groups.map((g) => g.heading)).not.toContain("Settings");
    expect(groups.map((g) => g.heading)).not.toContain("Set up");
    // Copilot chat is read-only, so every role gets it.
    expect(titles).toContain("Copilot");
    // Every role can view services, and the sidebar lists them for everyone.
    expect(titles).toContain("Services");
  });

  it("keeps Services for a project admin but hides organization-admin pages", () => {
    Object.assign(mockAdmin, { isAdmin: false, isOrgAdmin: false });
    const titles = openPalette({ ...all, canCreateProjects: false, canInviteMembers: false, canCreateCliTokens: false, canConfigureSreConnectors: false }).flatMap((g) => g.items.map((i) => i.title));
    expect(titles).toContain("Services");
    for (const hidden of ["Integrations", "Private agents", "Private Agent", "CLI Token", "Member"]) expect(titles).not.toContain(hidden);
  });
});

describe("command palette on a page with unsaved changes", () => {
  function Page({ dirty }: { dirty: boolean }) {
    return <>{useLeavePageDialog(dirty, "Your editor")}<CommandSearch /></>;
  }
  const chooseMonitors = () => {
    fireEvent.click(screen.getByRole("button", { name: /open command menu/i }));
    fireEvent.click(Array.from(document.querySelectorAll("[cmdk-item]")).find((item) => item.textContent === "Monitors")!);
  };

  it("asks first, and goes there once the person confirms", async () => {
    mockPush.mockClear();
    render(<Page dirty />);
    chooseMonitors();
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Leave page" }));
    expect(mockPush).toHaveBeenCalledWith("/monitors");
  });

  it("goes straight there when the changes were saved", () => {
    mockPush.mockClear();
    const { rerender } = render(<Page dirty />);
    rerender(<Page dirty={false} />);
    chooseMonitors();
    expect(mockPush).toHaveBeenCalledWith("/monitors");
  });
});

it.each([
  ["invite", "Member"], ["channel", "Notifications"], ["escalation", "On-call"], ["uptime", "Monitors"],
  ["phone", "Notifications"], ["person", "Member"], ["connector", "Integration"],
  ["create variable", "Secret"], ["sre", "Private Agent"], ["on-call schedule", "On-call schedule"],
])("finds %s", (word, title) => {
  Object.assign(mockAdmin, { isAdmin: true, isOrgAdmin: true });
  render(<CommandSearch {...all} />);
  fireEvent.click(screen.getByRole("button", { name: /open command menu/i }));
  fireEvent.change(document.querySelector("[cmdk-input]")!, { target: { value: word } });
  const found = Array.from(document.querySelectorAll("[cmdk-item]")).map((item) => item.textContent ?? "");
  expect(found.some((text) => text.includes(title))).toBe(true);
  if (word === "connector") expect(found[0]).toContain("Integration");
});
