import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { MonitorCreationWizard } from "./monitor-creation-wizard";

type Alerts = { failureThreshold: number; incidentSeverity?: string };
let mockType = "website";
let alerts: { value: Alerts; onChange: (value: Alerts) => void };
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
jest.mock("./monitor-form", () => ({
  MonitorForm: ({ onSave, monitorType, aiEndpoint }: { onSave: (data: unknown) => void; monitorType: string; aiEndpoint: boolean }) => (
    <button type="button" onClick={() => onSave({ formData: { type: monitorType, ...(aiEndpoint && { preset: "ai_endpoint" }) }, apiData: {} })}>next</button>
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

it("starts at 2 failures again when the type changes from heartbeat in the open wizard", async () => {
  mockType = "heartbeat";
  const view = render(<MonitorCreationWizard />);
  mockType = "website";
  view.rerender(<MonitorCreationWizard />);
  fireEvent.click(await screen.findByText("next"));
  expect(alerts.value.failureThreshold).toBe(2);
  expect(alerts.value.incidentSeverity).toBeUndefined();
});
