import { fireEvent, render, screen } from "@testing-library/react";
import { JobCreationWizard } from "./job-creation-wizard";
import { JobCreationWizardK6 } from "./job-creation-wizard-k6";

jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({ useJobPermissions: () => ({ canCreateJob: true }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({}) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ isLoading: false, error: null }) }));
jest.mock("@/hooks/use-tags", () => ({ useTestTags: () => ({ testTags: [], isLoading: false }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("next/navigation", () => {
  const router = { push: jest.fn(), replace: jest.fn() };
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams() };
});
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 5 }) }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("@/actions/create-job", () => ({ createJob: jest.fn() }));
jest.mock("./cron-scheduler", () => ({ __esModule: true, default: () => null }));

afterEach(() => sessionStorage.clear());

it.each([["Playwright", JobCreationWizard], ["k6", JobCreationWizardK6]])("keeps what was typed in the first step of a %s job after a reload", (_name, Wizard) => {
  const page = render(<Wizard />);
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly " } });
  fireEvent.change(screen.getByLabelText("Description"), { target: { value: "All of it" } });
  fireEvent(window, new Event("pagehide"));
  page.unmount();
  render(<Wizard />);
  expect(screen.getByLabelText("Title")).toHaveValue("Nightly ");
  expect(screen.getByLabelText("Description")).toHaveValue("All of it");
});
