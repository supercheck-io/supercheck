import { fireEvent, render, screen } from "@testing-library/react";

import {
  CreatePageContent,
  type QuickCreateCapabilities,
} from "./create-page-content";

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
};

describe("CreatePageContent", () => {
  beforeEach(() => {
    push.mockClear();
  });

  it("shows AI SRE and admin setup shortcuts for permitted users", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);

    expect(screen.getByText("Investigate with AI SRE")).toBeInTheDocument();
    expect(screen.getByText("Configure AI SRE")).toBeInTheDocument();
    expect(screen.getByText("Admin setup")).toBeInTheDocument();
    expect(screen.getByText("Automate browser flows")).toBeInTheDocument();
    expect(screen.getByText("Schedule browser suites")).toBeInTheDocument();
    expect(screen.getByText("Check HTTP endpoints")).toBeInTheDocument();
    expect(screen.getByText("Send Telegram alerts")).toBeInTheDocument();
    expect(screen.getByText("Start read-only triage")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Private Agent"));
    expect(push).toHaveBeenCalledWith("/org-admin?tab=private-agents");
  });

  it("describes the AI Endpoint Monitor as what it checks", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    expect(screen.getByText("Check an AI chat API")).toBeInTheDocument();
    expect(screen.getAllByText("Run scheduled flows")).toHaveLength(1); // the synthetic card only
  });

  it("opens the declare dialog from the Respond section", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    expect(screen.getByText("Respond to an incident")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Declare incident"));
    expect(push).toHaveBeenCalledWith("/incidents?new=1");
  });

  it("opens the Add service form from the Service shortcut", () => {
    render(<CreatePageContent capabilities={allCapabilities} />);
    fireEvent.click(screen.getByText("Service"));
    expect(push).toHaveBeenCalledWith("/services?create=true");
  });

  it("shows a viewer no create sections", () => {
    const none = Object.fromEntries(Object.keys(allCapabilities).map((k) => [k, false])) as QuickCreateCapabilities;
    render(<CreatePageContent capabilities={none} />);
    expect(screen.getByText(/You have view access in this project/)).toBeInTheDocument();
    for (const heading of ["Create new test", "Create new job", "Create new monitor", "Create status page", "Create variable", "Create notification channel"]) {
      expect(screen.queryByText(heading)).not.toBeInTheDocument();
    }
  });

  it("hides privileged setup shortcuts when capabilities are missing", () => {
    render(
      <CreatePageContent
        capabilities={{
          ...allCapabilities,
          canCreateProjects: false,
          canInviteMembers: false,
          canCreateCliTokens: false,
          canCreateSreServices: false,
          canConfigureSreConnectors: false,
          canDeclareIncidents: false,
          canScheduleMaintenance: false,
        }}
      />,
    );

    expect(screen.getByText("Investigate with AI SRE")).toBeInTheDocument();
    expect(screen.queryByText("Configure AI SRE")).not.toBeInTheDocument();
    expect(screen.queryByText("Admin setup")).not.toBeInTheDocument();
    expect(screen.queryByText("Private Agent")).not.toBeInTheDocument();
    expect(screen.queryByText("Respond to an incident")).not.toBeInTheDocument();
    expect(screen.queryByText("CLI Token")).not.toBeInTheDocument();
  });
});
