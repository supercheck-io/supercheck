import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MonitorCreationWizard } from "./monitor-creation-wizard";

const mockTestType = "agent";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ onTestsSelected }: { onTestsSelected: (t: unknown[]) => void }) => (
    <button type="button" onClick={() => onTestsSelected([{ id: "t1", name: "Bot", type: mockTestType }])}>
      pick test
    </button>
  ),
}));
jest.mock("next/navigation", () => {
  const router = { push: (...args: unknown[]) => mockPush(...args), replace: jest.fn() };
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams(`type=synthetic_test`) };
});
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: (severity: unknown) => { mockAsked(severity); return {}; } }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [mockProvider], isLoading:false, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5, maxJobNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [{code:"eu"}], isLoading: false }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({data:null}) }));
jest.mock("@/components/alerts/notification-provider-form", () => ({ NotificationProviderForm: () => null }));
jest.mock("@/lib/rbac/client-permissions", () => ({ ...jest.requireActual("@/lib/rbac/client-permissions"), canCreateNotifications: () => false }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  if (url === "/api/monitors") return { ok: true, json: async () => ({ id: "m1" }) };
  return { ok: true, status: 200, json: async () => (init?.method === "POST" ? { id: "made" } : [mockProvider]) };
});
 
const mockProvider = {id:"12345678-1234-4123-8123-123456789abc", type:"email", name:"Mail", isEnabled:true, config:{}};
const mockAsked = jest.fn();
const mockPush = jest.fn();
jest.mock("@/hooks/use-tests", () => ({useTest: () => ({data:undefined})}));
import { normalizeMonitorAlertConfig } from "@/lib/monitor-write";
import { alertSeverity } from "@/lib/sre/alert-severity";

it("saves the selected agent test with its documented failure threshold and severity", async () => {
  global.fetch = fetchMock as unknown as typeof fetch;
  render(<MonitorCreationWizard />);
  fireEvent.click(await screen.findByText("pick test"));
  fireEvent.change(screen.getByLabelText("Title"), {target:{value:"Agent QA"}});
  fireEvent.click(screen.getByRole("button",{name:"Create monitor"}));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const body = JSON.parse(fetchMock.mock.calls.find(([url])=>url==="/api/monitors")![1]!.body as string);
  expect(body.config.testId).toBe("t1");
  const result = normalizeMonitorAlertConfig(body.alertConfig, null, body.type);
  if (!result.ok) throw new Error(result.error);
  expect([result.value.failureThreshold, result.value.incidentSeverity ?? alertSeverity("monitor_failure")]).toEqual([3,"sev3"]);
});
