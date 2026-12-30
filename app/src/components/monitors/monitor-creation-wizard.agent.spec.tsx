import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MonitorCreationWizard } from "./monitor-creation-wizard";

const mockTestType = "agent";
let mockType = "synthetic_test";
let mockLocations = [{ code: "eu" }];

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./secret-picker", () => ({ SecretPicker: () => null }));
jest.mock("./location-config-section", () => ({
  LocationConfigSection: ({ onChange }: { onChange: (config: object) => void }) => (
    <button type="button" onClick={() => onChange({ enabled: true, locations: ["eu", "us", "asia"], threshold: 50, strategy: "majority" })}>use three</button>
  ),
}));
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
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams(`type=${mockType}`) };
});
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: (severity: unknown) => { mockAsked(severity); return {}; } }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [mockProvider], isLoading:false, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5, maxJobNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: mockLocations, isLoading: false }) }));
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
  fireEvent.click(screen.getByRole("button",{name:"Create monitor"}));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const body = JSON.parse(fetchMock.mock.calls.find(([url])=>url==="/api/monitors")![1]!.body as string);
  expect(body.config.testId).toBe("t1");
  // Named after its test.
  expect(body.name).toBe("Bot");
  const result = normalizeMonitorAlertConfig(body.alertConfig, null, body.type);
  if (!result.ok) throw new Error(result.error);
  expect([result.value.failureThreshold, result.value.incidentSeverity ?? alertSeverity("monitor_failure")]).toEqual([3,"sev3"]);
});

it("counts the chosen locations in the paid calls estimate after going back", async () => {
  mockType = "ai_endpoint";
  mockLocations = [{ code: "eu" }, { code: "us" }, { code: "asia" }];
  render(<MonitorCreationWizard />);
  const calls = async () => Number((await screen.findByTestId("ai-monthly-calls")).textContent!.match(/about ([\d,]+) calls/)![1].replaceAll(",", ""));
  const one = await calls();
  fireEvent.change(document.querySelector("input[name=aiConfig_model]")!, { target: { value: "gpt-4o-mini" } });
  fireEvent.click(document.querySelector("[name=aiConfig_noKey], [role=checkbox], [role=switch]")!);
  fireEvent.click(screen.getByRole("button", { name: /Next: Location/ }));
  fireEvent.click(await screen.findByText("use three"));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await calls()).toBe(one * 3);
});
