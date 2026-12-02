import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { JOBS_QUERY_KEY } from "@/hooks/use-jobs";
import { JobProvider } from "./job-context";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = jest.fn();
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
}

jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: { id: "p1" } }),
}));
jest.mock("@/hooks/use-executions", () => ({
  getExecutionsData: async () => undefined,
}));

const originalEventSource = globalThis.EventSource;

beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});
afterEach(() => {
  globalThis.EventSource = originalEventSource;
});

it("refetches the jobs list when a run reaches a terminal status, so Last Run updates", () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  const invalidate = jest.spyOn(client, "invalidateQueries");

  render(
    <QueryClientProvider client={client}>
      <JobProvider>
        <div />
      </JobProvider>
    </QueryClientProvider>,
  );

  const source = FakeEventSource.instances[0];
  act(() => {
    source.onmessage?.({
      data: JSON.stringify({ runId: "run-0", jobId: "test-1", status: "passed", hasJobId: false }),
    });
  });
  const jobKeys = () =>
    invalidate.mock.calls.map(([filters]) => (filters as { queryKey: readonly string[] }).queryKey).filter((key) => key === JOBS_QUERY_KEY);
  // A playground or single-test run does not touch the jobs list.
  expect(jobKeys()).toHaveLength(0);

  act(() => {
    source.onmessage?.({
      data: JSON.stringify({ runId: "run-1", jobId: "job-1", status: "passed", hasJobId: true }),
    });
  });
  expect(jobKeys()).toHaveLength(1);
  client.clear();
});
