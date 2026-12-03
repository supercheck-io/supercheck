import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
const mockParams = new URLSearchParams("type=website");
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => mockParams,
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));

import { MonitorCreationWizard } from "./monitor-creation-wizard";
import { MonitorForm } from "./monitor-form";

describe("website monitor SSL check while creating", () => {
  it("shows the SSL check controls before a target is entered, and turns them on for https", async () => {
    render(<MonitorCreationWizard />);
    expect(await screen.findByText("SSL Check")).toBeInTheDocument();
    expect(screen.getByText("Available for https:// targets.")).toBeInTheDocument();
    expect(screen.getByRole("switch")).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Target|URL/i), { target: { value: "https://example.com" } });
    expect(screen.getByRole("switch")).toBeEnabled();
  });

  it("sends the SSL settings with the create payload", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="website" onSave={onSave} />);

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
    fireEvent.change(screen.getByLabelText(/Target|URL/i), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.change(screen.getByPlaceholderText("30"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].apiData).toMatchObject({
      type: "website",
      target: "https://example.com",
      config: { enableSslCheck: true, sslDaysUntilExpirationWarning: 7 },
    });
  });

  it("never saves the SSL check as on for an http:// target", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="website" onSave={onSave} />);

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
    fireEvent.change(screen.getByLabelText(/Target|URL/i), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("switch"));
    // The switch stays on so it can be turned off, but the target is no longer https.
    fireEvent.change(screen.getByLabelText(/Target|URL/i), { target: { value: "http://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].apiData.config.enableSslCheck).toBe(false);
  });

  it("sends the project the form opened in with the create request", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      render(<MonitorForm hideAlerts monitorType="website" />);
      fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
      fireEvent.change(screen.getByLabelText(/Target|URL/i), { target: { value: "https://example.com" } });
      fireEvent.click(screen.getByRole("button", { name: /next|create/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/monitors", expect.anything()));
      expect(fetchMock.mock.calls[0][1].headers["x-supercheck-project-id"]).toBe("p1");
    } finally {
      global.fetch = originalFetch;
    }
  });
});
