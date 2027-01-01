import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

import { JobCreationWizard } from "./job-creation-wizard";

const ID = "0192f0c1-1111-7000-8000-000000000001";
const MAIL = { id: "c1", name: "Team mail", type: "email", config: {}, isEnabled: true };
const OFF = { id: "c2", name: "Old chat", type: "slack", config: {}, isEnabled: false };

let mockSearch = "";
let mockRole = "project_editor";
let mockChannels: { providers: object[]; isLoading: boolean; error: Error | null };
let mockTest: { data?: object; error?: object; isLoading?: boolean };
const mockUseTest = jest.fn();
const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter, useSearchParams: () => new URLSearchParams(mockSearch) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/actions/create-job", () => ({ createJob: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: mockRole } }) }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 1 }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ ...mockChannels, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: (severity?: string) => (severity ? { data: { who: { paged: true, target: "Shop on-call" } } } : {}) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { email: "priya@example.com" } }, isPending: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: (...args: unknown[]) => { mockUseTest(...args); return { isLoading: false, ...mockTest }; } }));
jest.mock("@/lib/describe-schedule", () => ({ ...jest.requireActual("@/lib/describe-schedule"), viewerTimeZone: () => "Asia/Kolkata" }));
// The alert step is reduced to the two edits these tests need.
jest.mock("@/components/alerts/alert-settings", () => ({
  AlertSettings: ({ value, onChange }: { value: object; onChange: (config: object) => void }) => (
    <>
      <button onClick={() => onChange({ ...value, enabled: false })}>Switch off</button>
      <button onClick={() => onChange({ ...value, incidentEnabled: false, notificationProviders: [] })}>No channel, no incident</button>
      <button onClick={() => onChange({ ...value, notificationProviders: ["a", "b"] })}>Too many channels</button>
      <button onClick={() => onChange({ ...value, alertOnFailure: false, alertOnSuccess: false, alertOnTimeout: false, notificationProviders: ["c1"] })}>No alert type</button>
    </>
  ),
}));
jest.mock("./cron-scheduler", () => ({ __esModule: true, default: ({ value }: { value: string }) => <output data-testid="cron">{value}</output> }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ selectedTests, onTestsSelected, required }: { selectedTests: { name: string }[]; onTestsSelected: (tests: object[]) => void; required: boolean }) => (
    <>
      <p data-testid="tests">{selectedTests.map(({ name }) => name).join(",") || (required ? "missing" : "none")}</p>
      <button type="button" onClick={() => onTestsSelected([{ id: "t1", name: "Checkout" }, { id: "t2", name: "Search" }])}>Pick two</button>
    </>
  ),
}));

const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
let jobAnswer: { ok: boolean; json: () => Promise<object> };
const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") posted.push({ url, body: JSON.parse(String(init.body)) });
  if (url === "/api/jobs") return jobAnswer;
  return { ok: true, status: 200, json: async () => (init?.method === "POST" ? { id: "made" } : []) };
});
const originalFetch = global.fetch;
const job = () => posted.filter(({ url }) => url === "/api/jobs").map(({ body }) => body);
const line = () => screen.getByTestId("when-it-fails");
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  posted.length = 0;
  mockSearch = "";
  mockRole = "project_editor";
  mockChannels = { providers: [MAIL, OFF], isLoading: false, error: null };
  mockTest = {};
  jobAnswer = { ok: true, json: async () => ({ success: true, job: { id: "j1" } }) };
  global.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe("?test=", () => {
  beforeEach(() => {
    mockSearch = `test=${ID}`;
    mockTest = { data: { id: ID, title: "Customer can sign in", type: "browser" } };
  });

  it("goes from a saved test to a daily job with one press and no typing", async () => {
    render(<JobCreationWizard />);
    expect(mockUseTest).toHaveBeenCalledWith(ID, { fresh: true });
    expect(screen.getByLabelText("Title")).toHaveValue("Customer can sign in, daily");
    expect(screen.getByTestId("tests")).toHaveTextContent("Customer can sign in");
    expect(screen.getByTestId("schedule-in-words")).toHaveTextContent("Every day at 9:30 AM your time (India), which is 4:00 AM UTC.");
    expect(line()).toHaveTextContent("Team mail");
    expect(line()).toHaveTextContent("SEV2 incident");
    expect(line()).toHaveTextContent("Shop on-call");

    click("Create job");
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith("/jobs"));
    expect(job()).toEqual([
      expect.objectContaining({
        name: "Customer can sign in, daily",
        cronSchedule: "0 4 * * *",
        tests: [{ id: ID }],
        jobType: "playwright",
        alertConfig: expect.objectContaining({ enabled: true, notificationProviders: ["c1"], alertOnFailure: true, alertOnTimeout: true }),
      }),
    ]);
    expect(sessionStorage.getItem("playwright-job-draft:p1")).toBeNull();
  });

  it("wins over an older draft", () => {
    sessionStorage.setItem("playwright-job-draft:p1", JSON.stringify({ name: "Old job", tests: [] }));
    render(<JobCreationWizard />);
    expect(screen.getByLabelText("Title")).toHaveValue("Customer can sign in, daily");
  });

  it("keeps the title within the limit of the form", () => {
    mockTest = { data: { id: ID, title: "x".repeat(255), type: "browser" } };
    render(<JobCreationWizard />);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toHaveLength(255);
  });

  it("waits for the test", () => {
    mockTest = { isLoading: true };
    render(<JobCreationWizard />);
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("opens the k6 form with a performance test", () => {
    mockTest = { data: { id: ID, name: "Checkout under load", type: "performance" } };
    render(<JobCreationWizard jobType="k6" />);
    expect(screen.getByLabelText("Title")).toHaveValue("Checkout under load, daily");
  });

  it.each([
    ["a test of another project", ID, { error: { status: 404 } }, "That test is not in this project"],
    ["a malformed id", "nope", {}, "That test is not in this project"],
    ["a performance test", ID, { data: { id: ID, title: "Load", type: "performance" } }, "This kind of job cannot run that test"],
    ["a failed request", ID, { error: { status: 500 } }, "The test could not be loaded"],
  ])("opens the empty form with a message for %s", (_, id, answer, message) => {
    mockSearch = `test=${id}`;
    mockTest = answer;
    render(<JobCreationWizard />);
    expect(screen.getByLabelText("Title")).toHaveValue("");
    expect(screen.getByTestId("tests")).toHaveTextContent("none");
    expect(toast.error).toHaveBeenCalledWith(message, expect.anything());
    if (id === "nope") expect(mockUseTest).toHaveBeenCalledWith(null, expect.anything());
  });
});

describe("Create job on the first step", () => {
  const fill = () => {
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly" } });
    click("Pick two");
  };

  it("checks the form first", async () => {
    render(<JobCreationWizard />);
    click("Create job");
    expect(await screen.findByText("Title is required")).toBeInTheDocument();
    expect(screen.getByTestId("tests")).toHaveTextContent("missing");
    expect(job()).toEqual([]);
  });

  it("keeps one test for a k6 job", async () => {
    render(<JobCreationWizard jobType="k6" />);
    fill();
    click("Create job");
    await waitFor(() => expect(job()).toHaveLength(1));
    expect(job()[0]).toMatchObject({ jobType: "k6", tests: [{ id: "t1" }] });
  });

  it("makes the person's own address the first channel of a project without one", async () => {
    mockChannels.providers = [];
    render(<JobCreationWizard />);
    expect(line()).toHaveTextContent("priya@example.com");
    fill();
    click("Create job");
    await waitFor(() => expect(job()).toHaveLength(1));
    expect(posted[0]).toMatchObject({ url: "/api/notification-providers", body: { type: "email", config: { emails: "priya@example.com" } } });
    expect(job()[0]).toMatchObject({ alertConfig: { enabled: true, notificationProviders: ["made"] } });
  });

  it("opens only an incident for someone who may not add a channel", async () => {
    mockRole = "project_viewer";
    mockChannels.providers = [];
    render(<JobCreationWizard />);
    expect(line()).toHaveTextContent("An admin can add one");
    fill();
    click("Create job");
    await waitFor(() => expect(job()).toHaveLength(1));
    expect(posted).toHaveLength(1);
    expect(job()[0]).toMatchObject({ alertConfig: { enabled: true, notificationProviders: [] } });
  });

  it.each([{ isLoading: true, error: null }, { isLoading: false, error: new Error("down") }])("does not save while the channels are unknown", (state) => {
    mockChannels = { providers: [], ...state };
    render(<JobCreationWizard />);
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
    click("Change what happens when it fails");
    expect(screen.getByRole("button", { name: "Create job" })).toBeDisabled();
    expect(screen.getByText(state.error ? /Could not load your channels/ : /Loading your channels/)).toBeInTheDocument();
  });

  it("shows the server's reason and lets the person try again", async () => {
    jobAnswer = { ok: false, json: async () => ({ success: false, error: "A job with this name already exists" }) };
    render(<JobCreationWizard />);
    fill();
    click("Create job");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to create job", { description: "A job with this name already exists" }));
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Title")).toHaveValue("Nightly");
    await waitFor(() => expect(screen.getByRole("button", { name: "Create job" })).toBeEnabled());
  });

  it("creates one job for two quick presses", async () => {
    render(<JobCreationWizard />);
    fill();
    click("Next: alert settings");
    await screen.findByRole("button", { name: "Back" });
    const create = screen.getByRole("button", { name: "Create job" });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalled());
    expect(job()).toHaveLength(1);
  });
});

describe("the alert step", () => {
  const openFromLine = () => click("Change what happens when it fails");

  it("changes the line, and the choice is saved and survives a refresh", async () => {
    const { unmount } = render(<JobCreationWizard />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly" } });
    click("Pick two");
    openFromLine();
    click("Switch off");
    click("Back");
    expect(screen.getByLabelText("Title")).toHaveValue("Nightly");
    expect(line()).toHaveTextContent("Failure alerts are off for this job");
    const drafts = { ...sessionStorage };
    unmount();
    for (const [key, value] of Object.entries(drafts)) sessionStorage.setItem(key, value as string);

    render(<JobCreationWizard />);
    expect(line()).toHaveTextContent("Failure alerts are off for this job");
    click("Create job");
    await waitFor(() => expect(job()).toHaveLength(1));
    expect(job()[0]).toMatchObject({ alertConfig: { enabled: false } });
  });

  it("does not take the old switched-off default of an open tab for a choice", () => {
    sessionStorage.setItem("playwright-job-alert-draft:p1", JSON.stringify({ enabled: false, notificationProviders: [] }));
    render(<JobCreationWizard />);
    expect(line()).toHaveTextContent("Team mail");
  });

  it("goes back to a form that is not finished", () => {
    render(<JobCreationWizard />);
    openFromLine();
    click("Create job");
    expect(toast.error).toHaveBeenCalledWith("Add a title and select a test first");
    expect(screen.getByLabelText("Title")).toBeInTheDocument();
    expect(job()).toEqual([]);
  });

  it.each([
    ["No channel, no incident", "Select a notification channel or enable incidents for failures or timeouts"],
    ["Too many channels", "You can only select up to 1 notification channels"],
    ["No alert type", "At least one alert type must be selected when alerts are enabled"],
  ])("refuses: %s", (edit, description) => {
    sessionStorage.setItem("playwright-job-draft:p1", JSON.stringify({ name: "Nightly", tests: [{ id: "t1", name: "Checkout" }] }));
    render(<JobCreationWizard />);
    openFromLine();
    click(edit);
    click("Create job");
    expect(toast.error).toHaveBeenCalledWith("Validation Error", { description });
    expect(job()).toEqual([]);
  });
});
