import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import EditJob from "./edit-job";
import { updateJob } from "@/actions/update-job";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));
// Stable identity: the component's load effect depends on `router`, so a fresh
// object per render would reset the form in an endless loop.
const mockRouter = { push: jest.fn(), replace: jest.fn() };
const mockSearchParams = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: () => ({ maxJobNotificationChannels: 5 }),
}));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: { userRole: "project_admin" } }),
  useOpenedProjectId: () => "p1",
}));
jest.mock("@/lib/rbac/client-permissions", () => ({
  canEditJobs: () => true,
  canDeleteJobs: () => true,
}));
jest.mock("@/actions/update-job", () => ({ updateJob: jest.fn() }));
jest.mock("@/actions/delete-job", () => ({ deleteJob: jest.fn() }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("@/components/shared/test-selector", () => () => null);
jest.mock("./cron-scheduler", () => () => null);
jest.mock("./next-run-display", () => () => null);
jest.mock("./cicd-settings", () => ({ CicdSettings: ({ onChange }: { onChange: () => void }) => <button onClick={onChange}>Create key</button> }));
jest.mock("./url-trigger-tooltip", () => ({ UrlTriggerTooltip: () => null }));

const mockUpdateJob = updateJob as jest.Mock;

const job = {
  id: "j1",
  name: "Nightly",
  description: "Runs the checkout flow",
  cronSchedule: "0 0 * * *",
  status: "passed" as const,
  tests: [{ id: "t1", name: "Checkout", type: "browser" }],
};

const warning =
  "Job saved, but its schedule could not be registered. Save it again to retry.";

// Walk the edit flow up to a changed form, then click the save button.
async function saveEditedJob(initial: Omit<typeof job, "description"> & { description?: string } = job) {
  render(<EditJob jobId="j1" initialJobData={initial} />);

  fireEvent.change(await screen.findByPlaceholderText("Enter job name"), {
    target: { value: "Nightly updated" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Next: Alert Settings" }));
  fireEvent.click(await screen.findByRole("button", { name: "Next: CI/CD Settings" }));

  const save = await screen.findByRole("button", { name: "Update Job" });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("EditJob save", () => {
  it("shows the schedule warning alongside the success toast", async () => {
    mockUpdateJob.mockResolvedValue({ success: true, job: { id: "j1", warning } });

    await saveEditedJob();

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("Job saved without a schedule", {
        description: warning,
      })
    );
    expect(toast.success).toHaveBeenCalled();
  });

  it("saves a job the API or CLI created without a description", async () => {
    mockUpdateJob.mockResolvedValue({ success: true, job: {} });
    await saveEditedJob({ ...job, description: undefined });
    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalledWith(expect.objectContaining({ name: "Nightly updated", description: "" }), "p1"));
  });

  it("keeps incidents enabled without a channel", async () => {
    mockUpdateJob.mockResolvedValue({ success: true, job: {} });
    const alertConfig = { enabled: true, notificationProviders: [], incidentEnabled: true };
    const initial = { ...job, alertConfig };
    await saveEditedJob(initial);
    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalledWith(expect.objectContaining({
      alertConfig: expect.objectContaining(alertConfig),
    }), "p1"));
  });

  it("sends an Auto incident severity as null, so a stored one is cleared", async () => {
    mockUpdateJob.mockResolvedValue({ success: true, job: { id: "j1" } });

    await saveEditedJob();

    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalled());
    expect(mockUpdateJob.mock.calls[0][0].alertConfig.incidentSeverity).toBeNull();
  });

  it("does not warn when the schedule was saved", async () => {
    mockUpdateJob.mockResolvedValue({ success: true, job: { id: "j1" } });

    await saveEditedJob();

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.warning).not.toHaveBeenCalled();
  });
});

describe("EditJob with unsaved changes", () => {
  const openForm = async () => {
    render(<><a href="/elsewhere">Elsewhere</a><EditJob jobId="j1" initialJobData={job} /></>);
    return screen.findByPlaceholderText("Enter job name");
  };

  it("lets Cancel stay or discard unsaved edits", async () => {
    const input = await openForm();
    fireEvent.change(input, { target: { value: "Edited" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockRouter.push).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Stay on page" }));
    expect(input).toHaveValue("Edited");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave page" }));
    expect(mockRouter.push).toHaveBeenCalledWith("/jobs");
  });

  it("cancels an unchanged job immediately", async () => {
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockRouter.push).toHaveBeenCalledWith("/jobs");
  });

  it("does not ask after only an API key change, which is already saved", async () => {
    render(<><a href="/elsewhere">Elsewhere</a><EditJob jobId="j1" initialJobData={job} /></>);
    await screen.findByPlaceholderText("Enter job name");
    fireEvent.click(screen.getByRole("button", { name: "Next: Alert Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next: CI/CD Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create key" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Update Job" })).toBeEnabled());
    fireEvent.click(screen.getByText("Elsewhere"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("asks before a link leaves the page, on every step", async () => {
    fireEvent.change(await openForm(), { target: { value: "Nightly updated" } });
    fireEvent.click(screen.getByText("Elsewhere"));
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stay on page" }));

    fireEvent.click(screen.getByRole("button", { name: "Next: Alert Settings" }));
    await screen.findByRole("button", { name: "Next: CI/CD Settings" });
    fireEvent.click(screen.getByText("Elsewhere"));
    fireEvent.click(await screen.findByRole("button", { name: "Leave page" }));
    expect(mockRouter.push).toHaveBeenCalledWith("/elsewhere");
  });

  it("does not ask when nothing changed", async () => {
    await openForm();
    fireEvent.click(screen.getByText("Elsewhere"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});
