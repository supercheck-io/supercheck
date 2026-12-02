import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JobProvider } from "./job-context";
import { JOB_QUERY_KEY, JOBS_QUERY_KEY } from "@/hooks/use-jobs";
import { RUNS_QUERY_KEY } from "@/hooks/use-runs";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p-1" }) }));
jest.mock("@/hooks/use-executions", () => ({ getExecutionsData: jest.fn(async () => ({ running: [], queued: [] })) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeEventSource.last = this; }
  close() {}
}

beforeAll(() => { (global as unknown as { EventSource: unknown }).EventSource = FakeEventSource; });

const send = (payload: object) => act(() => { FakeEventSource.last!.onmessage!({ data: JSON.stringify(payload) }); });

it("refreshes the jobs list and the job page when a job run ends, even one started elsewhere (SC-458)", () => {
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}><JobProvider><span /></JobProvider></QueryClientProvider>);
  send({ runId: "r-1", jobId: "j-1", status: "passed", hasJobId: true });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: JOBS_QUERY_KEY });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: [...JOB_QUERY_KEY, "j-1"] });
  // The job page refreshes its summary when this job's runs change.
  expect(invalidate).toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
  client.clear();
});

it("leaves job caches alone for a playground run", () => {
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}><JobProvider><span /></JobProvider></QueryClientProvider>);
  // A playground run is tracked from its running event too, so send that first.
  send({ runId: "r-2", jobId: "t-1", status: "running", hasJobId: false });
  send({ runId: "r-2", jobId: "t-1", status: "passed", hasJobId: false });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: JOBS_QUERY_KEY });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
});
