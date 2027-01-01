import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { JobCreationWizard } from "./job-creation-wizard";
import { JobCreationWizardK6 } from "./job-creation-wizard-k6";

const ID = "01900000-0000-7000-8000-000000000001";
const MAIL = { id: "c1", name: "Team mail", isEnabled: true };
const OFF = { id: "c2", name: "Old chat", isEnabled: false };
let mockParams = new URLSearchParams();
let mockTest: { data?: object; error?: Error | null; isLoading: boolean };
let mockChannels: { providers: object[]; isLoading: boolean; error: Error | null; isFetching?: boolean; isFetchedAfterMount?: boolean };
let mockProject: string | undefined;
let mockRole = "project_editor";
let mockCanCreate = true;
const mockUseTest = jest.fn();
const mockEmail = jest.fn(async () => "new-channel");

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));
const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter, useSearchParams: () => mockParams }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/actions/create-job", () => ({ createJob: jest.fn() }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 2 }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => mockProject, useProjectContext: () => ({ currentProject: { userRole: mockRole } }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ ...mockChannels, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({ useJobPermissions: () => ({ canCreateJob: mockCanCreate }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: (severity?: string) => (severity ? { data: { who: { paged: true, person: "Priya", target: "Shop" } } } : {}) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: (...args: unknown[]) => { mockUseTest(...args); return args[0] ? mockTest : { isLoading: false }; } }));
jest.mock("@/hooks/use-tags", () => ({ useTestTags: () => ({ testTags: [{ id: "g", name: "shop", color: null }], isLoading: false }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { email: "me@example.com" } } }) }));
jest.mock("@/components/first-run/first-monitor", () => ({ emailChannel: () => mockEmail() }));
jest.mock("@/components/alerts/alert-settings", () => ({
  AlertSettings: ({ value, onChange }: { value: object; onChange: (config: object) => void }) => (
    <button type="button" onClick={() => onChange({ ...value, enabled: false })}>Alerts off</button>
  ),
}));
jest.mock("./cron-scheduler", () => ({ __esModule: true, default: ({ value }: { value: string }) => <p data-testid="cron">{value}</p> }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ selectedTests, required, onTestsSelected }: { selectedTests: { name: string }[]; required: boolean; onTestsSelected: (tests: object[]) => void }) => (
    <div>
      <p data-testid="tests">{selectedTests.map(({ name }) => name).join()}</p>
      <p>{required ? "warns" : "neutral"}</p>
      <button type="button" onClick={() => onTestsSelected([])}>Remove test</button>
    </div>
  ),
}));

const originalFetch = global.fetch;
const fetchMock = jest.fn();
const sent = () => JSON.parse(fetchMock.mock.calls[0][1].body);
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  mockParams = new URLSearchParams({ test: ID });
  mockTest = { data: { id: ID, title: "Sign in", type: "browser" }, error: null, isLoading: false };
  mockChannels = { providers: [MAIL, OFF], isLoading: false, error: null };
  mockProject = "p1";
  mockRole = "project_editor";
  mockCanCreate = true;
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, job: { id: "j1" } }) });
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => { global.fetch = originalFetch; });

describe.each([
  { kind: "playwright", type: "browser", other: "performance", Wizard: JobCreationWizard },
  { kind: "k6", type: "performance", other: "browser", Wizard: JobCreationWizardK6 },
])("$kind job from a test", ({ kind, type, other, Wizard }) => {
  beforeEach(() => { mockTest.data = { id: ID, title: "Sign in", type, script: "secret" }; });

  it("is saved with one press: the test, a title, a daily schedule and alerts that are on", async () => {
    render(<Wizard />);
    expect(screen.getByLabelText("Title")).toHaveValue("Sign in, daily");
    expect(screen.getByTestId("tests")).toHaveTextContent("Sign in");
    expect(screen.getByRole("region", { name: "When it fails" })).toHaveTextContent(/Team mail.*SEV2 incident.*Priya/);
    press("Create job");
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith("/jobs"));
    expect(sent()).toEqual({
      name: "Sign in, daily", description: "", cronSchedule: "0 4 * * *", tests: [{ id: ID }], jobType: kind,
      alertConfig: expect.objectContaining({ enabled: true, notificationProviders: ["c1"], alertOnFailure: true, alertOnTimeout: true, alertOnSuccess: false }),
    });
    expect(mockUseTest).toHaveBeenCalledWith(ID, { fresh: true });
  });

  it("keeps the script out of the draft, and a title within 255 characters", () => {
    mockTest.data = { id: ID, title: "x".repeat(255), type, script: "secret" };
    render(<Wizard />);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toHaveLength(255);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("secret");
  });

  it("opens empty with a message for a test of another project, also when a cached copy exists", () => {
    mockTest.error = Object.assign(new Error("Test not found"), { status: 404 });
    render(<Wizard />);
    expect(screen.getByRole("alert")).toHaveTextContent("That test is not in this project");
    expect(screen.getByLabelText("Title")).toHaveValue("");
    expect(screen.getByTestId("tests")).toBeEmptyDOMElement();
    expect(screen.getByTestId("cron")).toBeEmptyDOMElement();
  });

  it("does not ask the server about an id that is none", () => {
    mockParams = new URLSearchParams({ test: "../jobs" });
    render(<Wizard />);
    expect(screen.getByRole("alert")).toHaveTextContent("not in this project");
    expect(mockUseTest).not.toHaveBeenCalledWith("../jobs", expect.anything());
  });

  it("says so when the test could not be loaded or is of the other kind", () => {
    mockTest.error = new Error("down");
    const { unmount } = render(<Wizard />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load the test");
    unmount();
    mockTest = { data: { id: ID, title: "Sign in", type: other }, error: null, isLoading: false };
    render(<Wizard />);
    expect(screen.getByRole("alert")).toHaveTextContent("performance test");
    expect(screen.getByLabelText("Title")).toHaveValue("");
  });

  it("waits for the test instead of filling in the form later", () => {
    mockTest = { isLoading: true };
    render(<Wizard />);
    expect(screen.queryByLabelText("Title")).toBeNull();
  });

  it("wins over an older draft, but a refresh keeps what was changed", async () => {
    sessionStorage.setItem(`${kind}-job-draft:p1`, JSON.stringify({ name: "Older", description: "", cronSchedule: "", tests: [] }));
    const first = render(<Wizard />);
    expect(screen.getByLabelText("Title")).toHaveValue("Sign in, daily");
    press("Remove test");
    first.unmount();
    render(<Wizard />);
    expect(screen.getByTestId("tests")).toBeEmptyDOMElement();
  });

  it("fills in the form when a reload gets the test that failed to load", () => {
    mockTest.error = new Error("down");
    const first = render(<Wizard />);
    first.unmount();
    mockTest.error = null;
    render(<Wizard />);
    expect(screen.getByLabelText("Title")).toHaveValue("Sign in, daily");
    expect(screen.getByTestId("tests")).toHaveTextContent("Sign in");
  });

  it("does not take over the alert choice of an older draft, not even after a refresh", () => {
    sessionStorage.setItem(`${kind}-job-alert-draft:p1`, JSON.stringify({ enabled: false, notificationProviders: [], edited: true }));
    const first = render(<Wizard />);
    first.unmount();
    render(<Wizard />);
    expect(screen.getByRole("region", { name: "When it fails" })).toHaveTextContent("Team mail");
  });

  it("shows no settings to edit while the channels cannot be read, so no empty list is kept", () => {
    mockChannels = { providers: [], isLoading: false, error: new Error("down") };
    const view = render(<Wizard />);
    press("Change what happens when it fails");
    expect(screen.queryByRole("button", { name: "Alerts off" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load your channels");
    mockChannels = { providers: [MAIL], isLoading: false, error: null };
    view.rerender(<Wizard />);
    press("Back");
    expect(screen.getByRole("region", { name: "When it fails" })).toHaveTextContent("Team mail");
  });

  it("waits for the project, and never touches the draft of another one", () => {
    mockProject = undefined;
    const view = render(<Wizard />);
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(sessionStorage).toHaveLength(0);
    expect(mockUseTest).not.toHaveBeenCalledWith(ID, expect.anything());
    mockProject = "p1";
    view.rerender(<Wizard />);
    press("Remove test");
    const draft = sessionStorage.getItem(`${kind}-job-draft:p1`);
    mockProject = "p2";
    view.rerender(<Wizard />);
    expect(screen.getByTestId("tests")).toHaveTextContent("Sign in");
    expect(sessionStorage.getItem(`${kind}-job-draft:p1`)).toBe(draft);
  });

  it("drops an offered test that was deleted before a refresh, and says so", async () => {
    const first = render(<Wizard />);
    first.unmount();
    mockTest = { error: Object.assign(new Error("Test not found"), { status: 404 }), isLoading: false };
    render(<Wizard />);
    expect(screen.getByTestId("tests")).toBeEmptyDOMElement();
    expect(screen.getByRole("alert")).toHaveTextContent("That test is not in this project");
    await act(async () => press("Create job"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("waits for the running fetch before it names an email for a project without a channel", async () => {
    mockChannels = { providers: [], isLoading: false, error: null, isFetching: true, isFetchedAfterMount: false };
    const view = render(<Wizard />);
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
    expect(screen.queryByText("me@example.com")).toBeNull();
    press("Change what happens when it fails");
    expect(screen.queryByRole("button", { name: "Alerts off" })).toBeNull();
    press("Back");
    mockChannels = { providers: [MAIL], isLoading: false, error: null, isFetching: false, isFetchedAfterMount: true };
    view.rerender(<Wizard />);
    press("Create job");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(mockEmail).not.toHaveBeenCalled();
    expect(sent().alertConfig.notificationProviders).toEqual(["c1"]);
  });

  it("names the person's email in a project without a channel, and makes the channel when the job is saved", async () => {
    mockChannels.providers = [];
    render(<Wizard />);
    expect(screen.getByRole("region", { name: "When it fails" })).toHaveTextContent("me@example.com");
    expect(mockEmail).not.toHaveBeenCalled();
    press("Create job");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(sent().alertConfig.notificationProviders).toEqual(["new-channel"]);
  });

  it("opens an incident only, for someone who may not add a channel", async () => {
    mockChannels.providers = [];
    mockRole = "project_viewer";
    render(<Wizard />);
    expect(screen.getByRole("region", { name: "When it fails" })).toHaveTextContent(/An admin can add one.*SEV2 incident/);
    press("Create job");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(mockEmail).not.toHaveBeenCalled();
    expect(sent().alertConfig).toMatchObject({ enabled: true, notificationProviders: [] });
  });

  it("keeps a choice to switch alerts off, and says what it does", async () => {
    render(<Wizard />);
    press("Change what happens when it fails");
    press("Alerts off");
    press("Back");
    expect(screen.getByRole("region", { name: "When it fails" })).toHaveTextContent("Failure alerts are off for this job");
    press("Create job");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(sent().alertConfig.enabled).toBe(false);
  });

  it("does not save while the channels are not known, or without permission", () => {
    mockChannels = { providers: [], isLoading: true, error: null };
    const first = render(<Wizard />);
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
    first.unmount();
    mockChannels = { providers: [], isLoading: false, error: new Error("down") };
    const second = render(<Wizard />);
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
    press("Change what happens when it fails");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load your channels");
    second.unmount();
    sessionStorage.clear();
    mockChannels = { providers: [MAIL], isLoading: false, error: null };
    mockCanCreate = false;
    render(<Wizard />);
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
    press("Change what happens when it fails");
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
  });

  it("still offers the settings when only the refresh of the channels failed", () => {
    mockChannels = { providers: [MAIL], isLoading: false, error: new Error("down") };
    render(<Wizard />);
    press("Change what happens when it fails");
    expect(screen.getByRole("button", { name: "Alerts off" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create job" })).toBeEnabled();
  });

  it("starts empty without an offered test, warns only after a try, and sends an unfinished form back from the alert step", async () => {
    mockParams = new URLSearchParams();
    render(<Wizard />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("neutral")).toBeInTheDocument();
    press("Create job");
    expect(await screen.findByText("warns")).toBeInTheDocument();
    expect(await screen.findByText("Title is required")).toBeInTheDocument();
    press("Change what happens when it fails");
    await act(async () => press("Create job"));
    expect(toast.error).toHaveBeenCalledWith("Fill in the job details first", expect.anything());
    expect(screen.getByLabelText("Title")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
