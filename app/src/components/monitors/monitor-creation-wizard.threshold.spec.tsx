import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MonitorCreationWizard } from "./monitor-creation-wizard";

type Alerts = { failureThreshold: number; incidentSeverity?: string; alertOnRecovery?: boolean };
let mockType = "website";
let mockAgentTest = false;
let alerts: { value: Alerts; onChange: (value: Alerts) => void };
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: null }), useOpenedProjectId: () => "p1" }));
jest.mock("./monitor-form", () => ({
  MonitorForm: ({ onSave, monitorType, aiEndpoint, initialData }: { onSave: (data: unknown) => void; monitorType: string; aiEndpoint: boolean; initialData?: { type: string } }) => (
    <button type="button" data-initial={initialData?.type ?? ""} onClick={() => onSave({ formData: { type: monitorType, agentTest: mockAgentTest, ...(aiEndpoint && { preset: "ai_endpoint" }) }, apiData: {} })}>next</button>
  ),
}));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: (props: never) => { alerts = props; return null; } }));
jest.mock("next/navigation", () => {
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams(`type=${mockType}`) };
});
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/hooks/use-tags", () => ({ useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [{ code: "eu" }], isLoading: false }) }));

afterEach(() => sessionStorage.clear());

it.each([
  ["website", 2], ["http_request", 2], ["ping_host", 2], ["port_check", 2], ["synthetic_test", 2], ["ai_endpoint", 2], ["mcp_server", 2],
  ["heartbeat", 1],
])("starts a new %s monitor at %i failures", async (type, failures) => {
  mockType = type;
  render(<MonitorCreationWizard />);
  fireEvent.click(await screen.findByText("next"));
  expect(alerts.value.failureThreshold).toBe(failures);
});

it.each(["ai_endpoint", "mcp_server"])("keeps the 1 failure someone picked for a new %s monitor", async (type) => {
  mockType = type;
  render(<MonitorCreationWizard />);
  fireEvent.click(await screen.findByText("next"));
  fireEvent.click(await screen.findByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByText("next"));
  React.act(() => alerts.onChange({ ...alerts.value, failureThreshold: 1 }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByText("next"));
  expect(alerts.value.failureThreshold).toBe(1);
});

describe("changing from a browser test to an agent test after an alert edit", () => {
  beforeEach(() => { mockType = "synthetic_test"; mockAgentTest = false; });
  afterEach(() => { mockAgentTest = false; });

  it.each<[string, Partial<Alerts>, unknown[]]>([
    ["neither was changed", { alertOnRecovery: false }, [3, "sev3"]],
    ["only the threshold was changed", { failureThreshold: 4 }, [4, "sev3"]],
    ["only the severity was changed", { incidentSeverity: "sev1" }, [3, "sev1"]],
  ])("uses the agent defaults for what was left alone: %s", async (_name, edit, expected) => {
    render(<MonitorCreationWizard />);
    fireEvent.click(await screen.findByText("next"));
    React.act(() => alerts.onChange({ ...alerts.value, ...edit }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    mockAgentTest = true;
    fireEvent.click(await screen.findByText("next"));
    expect([alerts.value.failureThreshold, alerts.value.incidentSeverity]).toEqual(expected);
    expect(alerts.value.alertOnRecovery).toBe(edit.alertOnRecovery ?? true);
  });

  it("keeps a chosen Auto severity for an agent test, also after a reload", async () => {
    mockAgentTest = true;
    const view = render(<MonitorCreationWizard />);
    fireEvent.click(await screen.findByText("next"));
    React.act(() => alerts.onChange({ ...alerts.value, incidentSeverity: undefined }));
    expect(alerts.value.incidentSeverity).toBeUndefined();
    await waitFor(() => expect(sessionStorage.getItem("monitor-draft-alert:p1:synthetic_test")).not.toBeNull());
    view.unmount();
    render(<MonitorCreationWizard />);
    fireEvent.click(await screen.findByText("next"));
    expect([alerts.value.failureThreshold, alerts.value.incidentSeverity]).toEqual([3, undefined]);
  });
});

describe("switching the type in the open wizard", () => {
  const drafts = () => ["data", "api", "location"].map((name) => sessionStorage.getItem(`monitor-draft-${name}:p1`));

  it("goes back to an empty first step with the defaults of the new type", async () => {
    mockType = "heartbeat";
    const view = render(<MonitorCreationWizard />);
    fireEvent.click(await screen.findByText("next"));
    expect(alerts.value.failureThreshold).toBe(1);
    // The drafts are saved a moment later.
    await waitFor(() => expect(drafts().every(Boolean)).toBe(true));
    mockType = "website";
    view.rerender(<MonitorCreationWizard />);
    const next = await screen.findByText("next");
    expect(next).toHaveAttribute("data-initial", "");
    expect(drafts().slice(0, 2)).toEqual([null, null]);
    fireEvent.click(next);
    expect(alerts.value.failureThreshold).toBe(2);
    expect(alerts.value.incidentSeverity).toBeUndefined();
  });

  it("goes back to the first step even when the address still names a later one", async () => {
    mockType = "heartbeat&wizardStep=alerts";
    sessionStorage.setItem("monitor-draft-data:p1", JSON.stringify({ type: "website" }));
    sessionStorage.setItem("monitor-draft-api:p1", JSON.stringify({ type: "website" }));
    render(<MonitorCreationWizard />);
    expect(await screen.findByText("next")).toHaveAttribute("data-initial", "");
  });

  it.each([["website", {}], ["ai_endpoint", { preset: "ai_endpoint" }]])("loses nothing when a %s monitor is reloaded on the Alert step", async (type, extra) => {
    const stored = type === "ai_endpoint" ? "http_request" : type;
    mockType = `${type}&wizardStep=alerts`;
    sessionStorage.setItem("monitor-draft-data:p1", JSON.stringify({ type: stored, ...extra }));
    sessionStorage.setItem("monitor-draft-api:p1", JSON.stringify({ type: stored }));
    sessionStorage.setItem(`monitor-draft-alert:p1:${type}`, JSON.stringify({ failureThreshold: 4 }));
    alerts = undefined as never;
    const view = render(<MonitorCreationWizard />);
    await waitFor(() => expect(alerts?.value.failureThreshold).toBe(4));
    mockType = type; // the wizard edits its own address on each step
    view.rerender(<MonitorCreationWizard />);
    expect(screen.queryByText("next")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("next")).toHaveAttribute("data-initial", stored);
  });
});
