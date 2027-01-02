import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { JobCreationWizard } from "./job-creation-wizard";
import { JobCreationWizardK6 } from "./job-creation-wizard-k6";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [{ id: "c1", name: "Team mail", isEnabled: true }], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({ useJobPermissions: () => ({ canCreateJob: true }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({}) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ isLoading: false, error: null }) }));
jest.mock("@/hooks/use-tags", () => ({ useTestTags: () => ({ testTags: [], isLoading: false }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: () => ({ maxJobNotificationChannels: 5 }),
}));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("./create-job", () => ({
  CreateJob: ({ onSave }: { onSave: (data: Record<string, unknown>) => void }) => (
    <button
      onClick={() =>
        onSave({
          name: "Nightly",
          description: "",
          cronSchedule: "0 0 * * *",
          tests: [{ id: "t1", name: "Checkout" }],
        })
      }
    >
      Continue
    </button>
  ),
}));

const warning = "Job created, but its schedule could not be registered.";

describe.each([
  { name: "Playwright", Wizard: JobCreationWizard },
  { name: "k6", Wizard: JobCreationWizardK6 },
])("$name job wizard", ({ Wizard }) => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, job: { id: "j1", warning } }),
    }) as unknown as typeof fetch;
  });

  afterEach(() => sessionStorage.clear());

  it("shows the schedule warning alongside the created toast", async () => {
    // Both wizards take the selected test from the per-project draft.
    const test = { id: "t1", name: "Checkout" };
    sessionStorage.setItem("k6-job-test-draft:p1", JSON.stringify(test));
    sessionStorage.setItem("playwright-job-draft:p1", JSON.stringify({ name: "", description: "", cronSchedule: "", tests: [test] }));
    render(<Wizard />);

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create job" }));

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("Job created without a schedule", {
        description: warning,
      })
    );
    expect(toast.success).toHaveBeenCalled();
  });
});
