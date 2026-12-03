import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));

import { MonitorForm } from "./monitor-form";

describe("monitor form invalid submit", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // The selected test has no FormMessage, so without the toast the button would look dead.
  it("toasts the first schema error for a field with no inline message", async () => {
    render(<MonitorForm hideAlerts monitorType="synthetic_test" />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Bot check" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Validation Error",
        expect.objectContaining({ description: "Please select a test to monitor" })
      )
    );
  });

  it("does not repeat an error that is already shown under its field", async () => {
    render(<MonitorForm hideAlerts monitorType="http_request" />);
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));

    expect(await screen.findByText(/Title must be at least 3 characters/)).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
