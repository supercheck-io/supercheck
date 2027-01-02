import { render, screen } from "@testing-library/react";
import { ParallelThreads } from "./parallel-threads";
import { ExecutionsDialog } from "./executions/executions-dialog";

const mockItem = (i: number) => ({ runId: `r${i}`, jobId: `j${i}`, jobName: `Job ${i}`, status: "running", startedAt: new Date().toISOString(), jobType: "playwright", source: "job" });
const mockRunning = Array.from({ length: 30 }, (_, i) => mockItem(i));
jest.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { userRole: "project_admin" } }) }));
jest.mock("@/hooks/use-executions", () => ({
  useExecutions: () => ({ running: mockRunning, queued: [], runningCount: 30, queuedCount: 0, runningCapacity: 40, queuedCapacity: 50, loading: false, refresh: jest.fn() }),
}));

it("offers the running and queued list as a button", () => {
  render(<ParallelThreads />);
  expect(screen.getByRole("button", { name: /running|executions/i })).toBeInTheDocument();
});

it("lets the keyboard reach the next page of executions", () => {
  render(<ExecutionsDialog open onOpenChange={jest.fn()} />);
  const next = screen.getByLabelText("Go to next page");
  expect(next.matches("button, a[href], [tabindex='0']")).toBe(true);
});
