import { fireEvent, render, screen } from "@testing-library/react";

import {
  CreatePageContent,
  type QuickCreateCapabilities,
} from "./create-page-content";
import { CREATE_GROUPS, createActionsFor } from "@/lib/create-actions";

const push = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

jest.mock("@/components/logo/k6-logo", () => ({
  K6Logo: () => <span>K6</span>,
}));

jest.mock("@/components/logo/playwright-logo", () => ({
  PlaywrightLogo: () => <span>PW</span>,
}));

const allCapabilities: QuickCreateCapabilities = {
  canCreateTests: true,
  canCreateJobs: true,
  canCreateMonitors: true,
  canCreateStatusPages: true,
  canCreateVariables: true,
  canCreateNotifications: true,
  canCreateProjects: true,
  canInviteMembers: true,
  canCreateCliTokens: true,
  canInvestigateSre: true,
  canCreateSreServices: true,
  canConfigureSreConnectors: true,
  canDeclareIncidents: true,
  canScheduleMaintenance: true,
  canCreateOnCallSchedules: true,
};
const none = Object.fromEntries(Object.keys(allCapabilities).map((k) => [k, false])) as QuickCreateCapabilities;
const headings = () => screen.queryAllByRole("heading", { level: 2 }).map((h) => h.textContent);

describe("CreatePageContent", () => {
  beforeEach(() => {
    push.mockClear();
  });

  it("shows the groups and cards in sidebar order", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    expect(headings()).toEqual(CREATE_GROUPS.map((g) => g.heading));
    const titles = screen.getAllByRole("button").map((card) => card.querySelector(".font-medium")!.textContent);
    expect(titles.slice(0, 8)).toEqual(createActionsFor("monitors").map((a) => a.title));
    expect(titles).toEqual([
      ...createActionsFor("monitors").map((a) => a.title),
      "Browser", "API", "Database", "Custom", "Agent", "Performance", "Record",
      ...(["jobs", "respond", "statusPages", "notifications", "setup", "admin"] as const).flatMap((id) => createActionsFor(id).map((a) => a.title)),
    ]);
    expect(screen.queryByText("Copilot")).not.toBeInTheDocument();
    expect(screen.queryByText("Incidents")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Private Agent"));
    expect(push).toHaveBeenCalledWith("/org-admin?tab=private-agents");
  });

  it("opens the new schedule form from the On-call schedule card, only with permission", () => {
    const { unmount } = render(<CreatePageContent capabilities={allCapabilities} />);
    fireEvent.click(screen.getByText("On-call schedule"));
    expect(push).toHaveBeenCalledWith("/on-call?tab=schedules&new=1");
    unmount();
    render(<CreatePageContent capabilities={{ ...allCapabilities, canCreateOnCallSchedules: false }} />);
    expect(screen.queryByText("On-call schedule")).not.toBeInTheDocument();
  });

  it("describes the AI Endpoint Monitor as what it checks", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    expect(screen.getByText("Check an AI endpoint")).toBeInTheDocument();
    expect(screen.getAllByText("Run scheduled flows")).toHaveLength(1); // the synthetic card only
  });

  it("opens the declare dialog from the Respond section", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    expect(screen.getByText("Incidents and on-call")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Declare incident"));
    expect(push).toHaveBeenCalledWith("/incidents?new=1");
  });

  it("opens the Add service form from the Service shortcut", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    fireEvent.click(screen.getByText("Service"));
    expect(push).toHaveBeenCalledWith("/services?create=true");
  });

  it.each([["a viewer", none], ["somebody who can only investigate", { ...none, canInvestigateSre: true }]])("tells %s there is nothing to create", (_name, capabilities) => {
    render(<CreatePageContent capabilities={capabilities} />);
    expect(screen.getByText(/You have view access in this project/)).toBeInTheDocument();
    expect(headings()).toEqual([]);
  });

  it("hides what a user may not create, gate by gate", () => {
    render(
      <CreatePageContent
        capabilities={{
          ...allCapabilities,
          canCreateProjects: false,
          canInviteMembers: false,
          canCreateCliTokens: false,
          canCreateSreServices: false,
          canConfigureSreConnectors: false,
          canCreateVariables: false,
          canDeclareIncidents: false,
          canScheduleMaintenance: false,
          canCreateOnCallSchedules: false,
        }}
      />,
    );
    expect(headings()).toEqual(["Create monitor", "Create test", "Create job", "Create status page", "Create notification channel"]);
  });
});
