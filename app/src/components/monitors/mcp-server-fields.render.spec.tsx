import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./secret-picker", () => ({ SecretPicker: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }), useSearchParams: () => new URLSearchParams() }));

import { MonitorForm, type FormValues } from "./monitor-form";

const form = (initialData?: Partial<FormValues>) =>
  render(<MonitorForm hideAlerts monitorType="mcp_server" onSave={jest.fn()} initialData={initialData as FormValues | undefined} />);
const saved = { name: "", type: "mcp_server", target: "https://mcp.example.com/mcp", interval: "300", mcpConfig_timeoutSeconds: "30" } as const;

describe("MCP server form", () => {
  it("starts with the tools and limits in one closed Advanced section, so the form fits without scrolling", () => {
    form();
    expect(screen.queryByTestId("mcp-tool-name")).toBeNull();
    expect(screen.queryByTestId("mcp-timeout")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Advanced/, expanded: false }));
    for (const id of ["mcp-required-tools-input", "mcp-tool-name", "mcp-timeout", "mcp-slow-ms", "mcp-protocol"]) expect(screen.getByTestId(id)).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Call a tool" })).toBeInTheDocument();
    // One section, and nothing collapsed inside it.
    expect(screen.getAllByRole("button", { name: /^Advanced/ })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Call a tool/ })).toBeNull();
  });

  it("starts open for a draft or monitor that already calls a tool", () => {
    form({ ...saved, mcpConfig_toolName: "search_docs" });
    expect(screen.getByTestId("mcp-tool-name")).toHaveValue("search_docs");
  });

  it("opens on an error and stays open once the value is fixed", async () => {
    form({ ...saved, mcpConfig_timeoutSeconds: "2" });
    fireEvent.click(screen.getByRole("button", { name: /^Advanced/, expanded: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Next/ }));
    const timeout = await screen.findByTestId("mcp-timeout");
    expect(screen.getByText("Enter a whole number from 5 to 60")).toBeInTheDocument();
    fireEvent.change(timeout, { target: { value: "7" } });
    expect(await screen.findByTestId("mcp-timeout")).toHaveValue("7");
    expect(screen.getByRole("button", { name: /^Advanced/, expanded: true })).toBeInTheDocument();
  });
});
