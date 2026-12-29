import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockSave = jest.fn();
const mockPush = jest.fn();
jest.mock("@/hooks/use-tags", () => ({ useSaveMonitorTags: () => ({ mutateAsync: mockSave }) }));
// Stand-in for step 1: submits a monitor with two picked tags.
jest.mock("./monitor-form", () => ({
  MonitorForm: ({ onSave }: { onSave: (data: Record<string, unknown>) => void }) => (
    <button
      type="button"
      onClick={() =>
        onSave({
          formData: { type: "http_request", name: "API", tags: [{ id: "t1", name: "api", color: null }, { id: "t2", name: "prod", color: null }] },
          apiData: { type: "http_request", name: "API", target: "https://example.com", config: {} },
        })
      }
    >
      Next
    </button>
  ),
}));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams("type=http_request"),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }), useOpenedProjectId: () => "p1" }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [{ code: "eu" }], isLoading: false }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { toast } from "sonner";
import { MonitorCreationWizard } from "./monitor-creation-wizard";

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m9" }) }) as jest.Mock;
});

async function createMonitor() {
  render(<MonitorCreationWizard />);
  fireEvent.click(await screen.findByRole("button", { name: "Next" }));
  fireEvent.click(await screen.findByRole("button", { name: /Create Monitor/ }));
}

it("saves the picked tags on the new monitor after it is created, never in the create request", async () => {
  await createMonitor();
  await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ monitorId: "m9", from: [], to: ["t1", "t2"] }));
  const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
  expect(body).not.toHaveProperty("tags");
  expect(mockPush).toHaveBeenCalledWith("/monitors/m9");
});

it("still opens the new monitor and says so when its tags fail to save", async () => {
  mockSave.mockRejectedValueOnce(new Error("One or more tags no longer exist"));
  await createMonitor();
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/monitors/m9"));
  expect(toast.error).toHaveBeenCalledWith("Monitor created, but its tags could not be saved", {
    description: "One or more tags no longer exist",
  });
  expect(global.fetch).toHaveBeenCalledTimes(1);
});
