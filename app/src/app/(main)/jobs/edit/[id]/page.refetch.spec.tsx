/** The real page, form, job provider and query client: what a refetch does to an open edit form. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JobProvider } from "@/components/jobs/job-context";
import { updateJob } from "@/actions/update-job";
import EditJobPage from "./page";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() } }));
const mockRouter = { push: jest.fn(), replace: jest.fn() };
const mockSearchParams = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
  useParams: () => ({ id: "j1" }),
  usePathname: () => "/jobs/edit/j1",
}));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 5 }) }));
const mockProject = { id: "p1", userRole: "project_admin" };
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: mockProject }),
  useOpenedProjectId: () => "p1",
}));
jest.mock("@/hooks/use-executions", () => ({ getExecutionsData: jest.fn(async () => ({ running: [], queued: [] })) }));
jest.mock("@/lib/rbac/client-permissions", () => ({ canEditJobs: () => true, canDeleteJobs: () => true }));
jest.mock("@/actions/update-job", () => ({ updateJob: jest.fn() }));
jest.mock("@/actions/delete-job", () => ({ deleteJob: jest.fn() }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("@/components/shared/test-selector", () => () => null);
jest.mock("@/components/jobs/cron-scheduler", () => () => null);
jest.mock("@/components/jobs/next-run-display", () => () => null);
jest.mock("@/components/jobs/cicd-settings", () => ({ CicdSettings: () => null }));
jest.mock("@/components/jobs/url-trigger-tooltip", () => ({ UrlTriggerTooltip: () => null }));

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeEventSource.last = this;
  }
  close() {}
}

const LOADED = "2026-12-01T00:00:00.000Z";
const initial = {
  id: "j1", name: "Nightly", description: "Runs the checkout flow", cronSchedule: "*/5 * * * *", status: "passed",
  lastRunAt: "2026-12-25T10:00:00.000Z", updatedAt: LOADED,
  tests: [{ id: "t1", name: "Checkout", type: "browser" }],
};
let server: typeof initial;
let down: boolean;
let client: QueryClient;
const fetchMock = jest.fn(async () =>
  down
    ? { ok: false, status: 500, statusText: "Error", json: async () => ({ error: "Failed to fetch job" }) }
    : { ok: true, status: 200, json: async () => structuredClone(server) },
);

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(global, { EventSource: FakeEventSource, fetch: fetchMock });
  server = structuredClone(initial);
  down = false;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.mocked(updateJob).mockResolvedValue({ success: true, job: { id: "j1" } } as never);
});

const nameField = () => screen.getByPlaceholderText<HTMLInputElement>("Enter job name");
const visit = () =>
  render(<QueryClientProvider client={client}><JobProvider><EditJobPage /></JobProvider></QueryClientProvider>);

async function visitAndType(name: string) {
  visit();
  fireEvent.change(await screen.findByPlaceholderText("Enter job name"), { target: { value: name } });
}
async function refetched() {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await act(async () => {});
}
async function ownRunEnds() {
  await act(async () => {
    FakeEventSource.last.onmessage!({ data: JSON.stringify({ runId: "r1", jobId: "j1", status: "passed", hasJobId: true }) });
  });
  await refetched();
}
async function save() {
  fireEvent.click(screen.getByRole("button", { name: "Next: Alert Settings" }));
  fireEvent.click(await screen.findByRole("button", { name: "Next: CI/CD Settings" }));
  const button = await screen.findByRole("button", { name: "Update Job" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(updateJob).toHaveBeenCalled());
}

it("keeps what was typed, and the version it was loaded with, when the job runs while the form is open", async () => {
  await visitAndType("My new name");
  // The run moved lastRunAt, and a colleague saved the job meanwhile.
  Object.assign(server, { lastRunAt: "2026-12-25T10:05:00.000Z", name: "Colleague's name", updatedAt: "2026-12-25T10:04:00.000Z" });
  await ownRunEnds();

  expect(nameField().value).toBe("My new name");
  await save();
  // The older version makes the server refuse the save instead of overwriting the colleague's change.
  expect(updateJob).toHaveBeenCalledWith(expect.objectContaining({ name: "My new name", expectedUpdatedAt: LOADED }), "p1");
});

it("keeps what was typed when the tab is left and shown again after a run", async () => {
  await visitAndType("My new name");
  server.lastRunAt = "2026-12-25T10:05:00.000Z";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await refetched();
  expect(nameField().value).toBe("My new name");
});

it("keeps the form open when a later refetch fails", async () => {
  await visitAndType("My new name");
  down = true;
  await ownRunEnds();
  expect(nameField().value).toBe("My new name");
});

it("starts the next visit from the saved job and its new version", async () => {
  await visitAndType("First edit");
  await save();
  await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith("/jobs"));
  cleanup();

  Object.assign(server, { name: "First edit", updatedAt: "2026-12-25T11:00:00.000Z" });
  jest.mocked(updateJob).mockClear();
  await visitAndType("Second edit");
  await save();
  expect(updateJob).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Second edit", expectedUpdatedAt: "2026-12-25T11:00:00.000Z" }), "p1",
  );
});
