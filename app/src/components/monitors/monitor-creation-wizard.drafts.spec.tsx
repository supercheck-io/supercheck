import { fireEvent, render, screen } from "@testing-library/react";
import { MonitorCreationWizard } from "./monitor-creation-wizard";

let mockProjectId = "p1";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: null }), useOpenedProjectId: () => mockProjectId }));
jest.mock("./monitor-form", () => ({
  MonitorForm: ({ initialData, onKeep }: { initialData?: { name?: string }; onKeep: (form: object) => void }) => (
    <button type="button" data-testid="restored" onClick={() => onKeep({ type: "http_request", name: "Half typed" })}>{initialData?.name ?? ""}</button>
  ),
}));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams("type=http_request"),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/hooks/use-tags", () => ({ useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [{ code: "eu" }], isLoading: false }) }));

const draft = JSON.stringify({ type: "http_request", name: "Old project monitor" });

beforeEach(() => sessionStorage.setItem("monitor-draft-data:p1", draft));
afterEach(() => {
  sessionStorage.clear();
  mockProjectId = "p1";
});

it("restores a monitor draft made in the same project", () => {
  render(<MonitorCreationWizard />);
  expect(screen.getByTestId("restored")).toHaveTextContent("Old project monitor");
});

it("never restores a monitor draft from another project, and leaves that draft alone", () => {
  mockProjectId = "p2";
  sessionStorage.setItem("monitor-draft-data", draft); // the unscoped draft the old wizard restored into any project
  render(<MonitorCreationWizard />);
  expect(screen.getByTestId("restored").textContent).toBe("");
  expect(sessionStorage.getItem("monitor-draft-data:p1")).toBe(draft);
});

it("restores what was typed in the first step, without the payload of an earlier version", () => {
  sessionStorage.setItem("monitor-draft-api:p1", "{}");
  const page = render(<MonitorCreationWizard />);
  fireEvent.click(screen.getByTestId("restored"));
  page.unmount();
  expect(sessionStorage.getItem("monitor-draft-api:p1")).toBeNull();
  render(<MonitorCreationWizard />);
  expect(screen.getByTestId("restored")).toHaveTextContent("Half typed");
});
