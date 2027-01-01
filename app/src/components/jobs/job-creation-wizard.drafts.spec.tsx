import { render, screen } from "@testing-library/react";
import { JobCreationWizard } from "./job-creation-wizard";

const JobCreationWizardK6 = () => <JobCreationWizard jobType="k6" />;

let mockProjectId = "p1";
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => mockProjectId }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/hooks/use-new-alert-channels", () => ({ useNewAlertChannels: () => ({ providers: [], working: [], state: "ready", mayAddChannel: true }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({}) }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 5 }) }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("./create-job", () => ({
  CreateJob: ({ selectedTests }: { selectedTests: { name: string }[] }) => (
    <p data-testid="restored">{selectedTests.map((test) => test.name).join(",")}</p>
  ),
}));

const test = { id: "t1", name: "Old project test" };
const draft = { name: "Old job", description: "", cronSchedule: "", tests: [test] };
const wizards = [
  { name: "Playwright", Wizard: JobCreationWizard, key: "playwright-job-draft" },
  { name: "k6", Wizard: JobCreationWizardK6, key: "k6-job-draft" },
];

afterEach(() => {
  sessionStorage.clear();
  mockProjectId = "p1";
});

describe.each(wizards)("$name job wizard drafts", ({ Wizard, key }) => {
  beforeEach(() => sessionStorage.setItem(`${key}:p1`, JSON.stringify(draft)));

  it("restores a draft made in the same project", () => {
    render(<Wizard />);
    expect(screen.getByTestId("restored")).toHaveTextContent("Old project test");
  });

  it("never restores a draft from another project, and leaves that draft alone", () => {
    mockProjectId = "p2";
    sessionStorage.setItem(key, JSON.stringify(draft)); // the unscoped draft the old wizard restored into any project
    render(<Wizard />);
    expect(screen.getByTestId("restored").textContent).toBe("");
    expect(sessionStorage.getItem(`${key}:p1`)).toBe(JSON.stringify(draft));
  });
});
