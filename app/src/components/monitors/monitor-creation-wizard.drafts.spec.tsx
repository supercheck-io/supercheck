import { fireEvent, render, screen } from "@testing-library/react";
import { MonitorCreationWizard } from "./monitor-creation-wizard";

let mockProjectId = "p1";
let mockUserId = "";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: null }), useOpenedProjectId: () => mockProjectId }));
jest.mock("./monitor-form", () => ({
  MonitorForm: ({ initialData, onKeep, onCancel }: { initialData?: { name?: string }; onKeep: (form: object) => void; onCancel: () => void }) => (<>
    <button type="button" data-testid="restored" onClick={() => onKeep({ type: "http_request", name: "Half typed" })}>{initialData?.name ?? ""}</button>
    <button type="button" onClick={onCancel}>Cancel</button>
  </>),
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
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: mockUserId ? { user: { id: mockUserId } } : null }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [{ code: "eu" }], isLoading: false }) }));

const draft = JSON.stringify({ type: "http_request", name: "Old project monitor" });

beforeEach(() => sessionStorage.setItem("monitor-draft-data:p1", draft));
afterEach(() => {
  sessionStorage.clear();
  mockProjectId = "p1";
  mockUserId = "";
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

it("never shows what one person typed to the next one who signs in on this tab", () => {
  mockUserId = "anna";
  const page = render(<MonitorCreationWizard />);
  fireEvent.click(screen.getByTestId("restored"));
  page.unmount();
  mockUserId = "ben";
  const other = render(<MonitorCreationWizard />);
  expect(screen.getByTestId("restored").textContent).toBe("");
  other.unmount();
  mockUserId = "anna";
  render(<MonitorCreationWizard />);
  expect(screen.getByTestId("restored")).toHaveTextContent("Half typed");
});

it("starts empty after Cancel, also when the page is left right after it", () => {
  const page = render(<MonitorCreationWizard />);
  fireEvent.click(screen.getByText("Cancel"));
  fireEvent.click(screen.getByTestId("restored")); // the form keeps what it holds on pagehide
  page.unmount();
  render(<MonitorCreationWizard />);
  expect(screen.getByTestId("restored").textContent).toBe("");
});
