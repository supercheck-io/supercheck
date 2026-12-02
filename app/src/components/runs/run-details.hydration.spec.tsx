import { act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunDetails } from "./run-details";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }) }));
jest.mock("./run-status-listener", () => ({ RunStatusListener: () => null }));
jest.mock("./ai-job-analyze-button", () => ({ AIJobAnalyzeButton: () => null }));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("@/components/playground/performance-test-report", () => ({ PerformanceTestReport: () => null }));
jest.mock("@/components/nav-user", () => ({ NavUser: () => null }));

const completedAt = "2026-12-02T04:00:00.000Z";
const run = {
  id: "run-1",
  jobId: "job-1",
  jobName: "Load",
  jobType: "k6",
  status: "passed",
  testCount: 1,
  location: "us-east",
  completedAt,
};
const metadata = [{ code: "us-east", name: "US East", region: null, flag: "🇺🇸", coordinates: null, isEnabled: true }];
const ui = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <RunDetails run={run} />
  </QueryClientProvider>
);

beforeEach(() => {
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const data = url.endsWith("/permissions") ? { userRole: "project_viewer" } : url.includes("/locations/metadata") ? metadata : {};
    return { ok: true, status: 200, json: async () => ({ success: true, data }) } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

it("hydrates without a mismatch when the browser's clock and saved cache differ from the server's", async () => {
  // Server: 20s after completion ("less than a minute ago"), no saved locations.
  jest.useFakeTimers({ now: new Date(Date.parse(completedAt) + 20_000), advanceTimers: true });
  const html = renderToString(ui(new QueryClient()));
  expect(html).toContain("us-east");

  // Browser: hydrates 20s later ("1 minute ago") with the location names restored from its saved cache.
  jest.setSystemTime(Date.parse(completedAt) + 40_000);
  const browserClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  browserClient.setQueryData(["locations", "metadata"], metadata);
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);
  const onRecoverableError = jest.fn();
  let root: ReturnType<typeof hydrateRoot> | undefined;
  await act(async () => {
    root = hydrateRoot(container, ui(browserClient), { onRecoverableError });
  });

  expect(onRecoverableError).not.toHaveBeenCalled();
  // After hydration the browser's values are shown.
  expect(container.textContent).toContain("1 minute ago");
  expect(container.textContent).toContain("US East");
  act(() => root?.unmount());
  container.remove();
});
