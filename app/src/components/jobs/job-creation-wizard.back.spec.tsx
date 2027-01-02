import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { JobCreationWizard } from "./job-creation-wizard";
import { JobCreationWizardK6 } from "./job-creation-wizard-k6";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [{ id: "c1", name: "Team mail", isEnabled: true }], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({ useJobPermissions: () => ({ canCreateJob: true }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({}) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ isLoading: false, error: null }) }));
jest.mock("@/hooks/use-tags", () => ({ useTestTags: () => ({ testTags: [], isLoading: false }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
const mockRouter = { push: jest.fn(), replace: jest.fn() };
const mockParams = new URLSearchParams();
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter, useSearchParams: () => mockParams }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/actions/create-job", () => ({ createJob: jest.fn() }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 5 }) }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("./cron-scheduler", () => ({ __esModule: true, default: () => null }));
jest.mock("./next-run-display", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ selectedTests }: { selectedTests: { name?: string }[] }) => <p data-testid="tests">{selectedTests.map((test) => test.name).join(",")}</p>,
}));

const test = { id: "t1", name: "Checkout", type: "browser" };
const draft = { name: "", description: "", cronSchedule: "", tests: [test] };
const originalFetch = global.fetch;

describe.each([
  { name: "Playwright", Wizard: JobCreationWizard, drafts: { "playwright-job-draft:p1": draft } },
  { name: "k6", Wizard: JobCreationWizardK6, drafts: { "k6-job-draft:p1": draft, "k6-job-test-draft:p1": test } },
])("$name job wizard", ({ Wizard, drafts, name }) => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(drafts)) sessionStorage.setItem(key, JSON.stringify(value));
  });
  afterEach(() => {
    sessionStorage.clear();
    global.fetch = originalFetch;
  });

  it("shows the entered details and the tests again after Back, and creates the job with them", async () => {
    const alertConfig = { enabled: true, notificationProviders: [], alertOnFailure: true, incidentEnabled: true };
    sessionStorage.setItem(`${name.toLowerCase()}-job-alert-draft:p1`, JSON.stringify(alertConfig));
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, job: { id: "j1" } }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<Wizard />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Runs every night" } });
    fireEvent.click(screen.getByRole("button", { name: "Next: alert settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Back" }));

    expect(screen.getByLabelText("Title")).toHaveValue("Nightly");
    expect(screen.getByLabelText("Description")).toHaveValue("Runs every night");
    expect(screen.getByTestId("tests")).toHaveTextContent("Checkout");

    fireEvent.click(screen.getByRole("button", { name: "Next: alert settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create job" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ name: "Nightly", alertConfig, tests: [{ id: "t1" }] });
  });

  it("moves on without a description, which the edit form and API do not require either", async () => {
    render(<Wizard />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly" } });
    fireEvent.click(screen.getByRole("button", { name: "Next: alert settings" }));
    expect(await screen.findByRole("button", { name: "Back" })).toBeInTheDocument();
  });

  it("hydrates without a mismatch when the browser has a saved draft", async () => {
    const saved = Object.entries(drafts);
    sessionStorage.clear(); // the server has no draft
    const html = renderToString(<Wizard />);
    for (const [key, value] of saved) sessionStorage.setItem(key, JSON.stringify(value));
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    const onRecoverableError = jest.fn();
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, <Wizard />, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Checkout");
    act(() => root?.unmount());
    container.remove();
  });
});
