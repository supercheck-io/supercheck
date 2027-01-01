import React from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MonitorForm } from "./monitor-form";

let testType = "agent";
const alertProps: { current?: { value: { failureThreshold: number; incidentSeverity?: string }; agentTest: boolean; sourceId?: string; onChange: (c: unknown) => void } } = {};

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ onTestsSelected }: { onTestsSelected: (t: unknown[]) => void }) => (
    <button type="button" onClick={() => onTestsSelected([{ id: "t1", name: "Bot", type: testType }])}>
      pick test
    </button>
  ),
}));
jest.mock("@/components/alerts/alert-settings", () => ({
  AlertSettings: (props: never) => {
    alertProps.current = props;
    return <div data-testid="alert-settings" />;
  },
}));
const mockParams = new URLSearchParams("type=synthetic_test&tab=alerts");
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => mockParams,
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({
  useTest: (id: string | null) => ({ data: id ? { id, title: "Bot", name: "Bot", type: testType, tags: [] } : undefined }),
}));

const props = { hideAlerts: false, monitorType: "synthetic_test" as const };
// A new monitor reaches the alert step after the first form submit.
async function openAlertsOnCreate() {
  render(<MonitorForm {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "pick test" }));
  fireEvent.click(screen.getByRole("button", { name: /^Advanced/ }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Bot check" } });
  fireEvent.click(screen.getByRole("button", { name: /Create|Next/ }));
  await screen.findByTestId("alert-settings");
}

describe("monitor form on an agent test", () => {
  beforeEach(() => {
    alertProps.current = undefined;
    mockParams.set("tab", "alerts");
  });

  it("defaults a new monitor to 3 failures and sev3 and shows the agent warning", async () => {
    await openAlertsOnCreate();
    expect(alertProps.current?.agentTest).toBe(true);
    expect(alertProps.current?.value).toMatchObject({ failureThreshold: 3, incidentSeverity: "sev3" });
  });

  it("keeps other test types at their normal defaults", async () => {
    testType = "browser";
    await openAlertsOnCreate();
    expect(alertProps.current?.agentTest).toBe(false);
    expect(alertProps.current?.value.failureThreshold).toBe(2);
    expect(alertProps.current?.value.incidentSeverity).toBeUndefined();
    testType = "agent";
  });

  it("restores the previous defaults when a new monitor switches from an agent test to another type", async () => {
    await openAlertsOnCreate();
    expect(alertProps.current?.value).toMatchObject({ failureThreshold: 3, incidentSeverity: "sev3" });
    testType = "browser";
    fireEvent.click(screen.getByRole("button", { name: /Back|Previous/ }));
    fireEvent.click(screen.getByRole("button", { name: "pick test" }));
    fireEvent.click(screen.getByRole("button", { name: /Create|Next/ }));
    await screen.findByTestId("alert-settings");
    testType = "agent";
    expect(alertProps.current?.agentTest).toBe(false);
    expect(alertProps.current?.value.failureThreshold).toBe(2);
    expect(alertProps.current?.value.incidentSeverity).toBeUndefined();
  });

  it("leaves a stored monitor untouched on edit", async () => {
    mockParams.delete("tab");
    render(<MonitorForm {...props} editMode id="m1" initialData={{ type: "synthetic_test", syntheticConfig_testId: "t1" } as never} alertConfig={{ enabled: true, failureThreshold: 1 } as never} />);
    fireEvent.click(screen.getByRole("button", { name: /Configure Alerts/ }));
    await screen.findByTestId("alert-settings");
    expect(alertProps.current?.value.failureThreshold).toBe(1);
    expect(alertProps.current?.value.incidentSeverity).toBeUndefined();
  });

  it("keeps 1 failure for a stored monitor that has no alert settings", async () => {
    mockParams.delete("tab");
    render(<MonitorForm {...props} editMode id="m1" initialData={{ type: "synthetic_test", syntheticConfig_testId: "t1" } as never} alertConfig={null} />);
    fireEvent.click(screen.getByRole("button", { name: /Configure Alerts/ }));
    await screen.findByTestId("alert-settings");
    expect(alertProps.current?.value.failureThreshold).toBe(1);
    expect(alertProps.current?.sourceId).toBe("m1");
  });

  it("opens a saved monitor on its alert settings with ?tab=alerts, and saves from there", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    global.fetch = fetchMock as never;
    render(<MonitorForm {...props} editMode id="m1" initialData={{ type: "synthetic_test", syntheticConfig_testId: "t1" } as never} initialConfig={{ testId: "t1" }} alertConfig={{ enabled: false, notificationProviders: ["c1"], alertOnFailure: true } as never} />);
    expect(screen.getByTestId("alert-settings")).toBeInTheDocument();
    act(() => alertProps.current!.onChange({ ...alertProps.current!.value, enabled: true }));
    fireEvent.click(screen.getByRole("button", { name: /Update Monitor/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/monitors/m1", expect.objectContaining({ method: "PUT" })));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ alertConfig: { enabled: true, notificationProviders: ["c1"] }, config: { testId: "t1" } });
  });
});
