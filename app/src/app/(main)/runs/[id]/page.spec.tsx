import RunPage from "./page";

const mockGetRun = jest.fn();
jest.mock("@/actions/get-runs", () => ({ getRun: (...a: unknown[]) => mockGetRun(...a) }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: async () => ({ userId: "u1", organizationId: "o1", project: { id: "p-active" } }),
}));
jest.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
const mockRunDetails = jest.fn((_props: unknown) => null);
const mockBreadcrumbs = jest.fn((_props: unknown) => null);
jest.mock("@/components/runs/run-details", () => ({ RunDetails: (p: unknown) => mockRunDetails(p) }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: (p: unknown) => mockBreadcrumbs(p) }));

jest.mock("@/components/runs/run-failure-line", () => ({ RunFailureLine: () => null, RunFailureLineSkeleton: () => null }));

const RUN_ID = "018f0000-0000-7000-8000-000000000001";

// SC-374: the run page shows only the active project's runs; alert links use /notification-run instead.
it("loads the run within the active project", async () => {
  mockGetRun.mockResolvedValue({ id: RUN_ID, jobId: null, jobName: "Nightly" });
  await RunPage({ params: Promise.resolve({ id: RUN_ID }), searchParams: Promise.resolve({}) });
  expect(mockGetRun).toHaveBeenCalledWith(RUN_ID, { projectId: "p-active" });
});

it("renders not found when the run is in another project", async () => {
  mockGetRun.mockResolvedValue(null);
  await expect(RunPage({ params: Promise.resolve({ id: RUN_ID }), searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
});

// During a short outage a link from an alert must not say that the run does not exist.
it("reports a failed load as an error that can be tried again, not as a missing run", async () => {
  mockGetRun.mockRejectedValue(new Error("Failed to fetch run"));
  await expect(RunPage({ params: Promise.resolve({ id: RUN_ID }), searchParams: Promise.resolve({}) })).rejects.toThrow("Failed to fetch run");
});

it("renders not found for a malformed id without asking the database", async () => {
  mockGetRun.mockClear();
  await expect(RunPage({ params: Promise.resolve({ id: "abc" }), searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
  expect(mockGetRun).not.toHaveBeenCalled();
});

async function renderTree(from?: string) {
  mockGetRun.mockResolvedValue({ id: RUN_ID, jobId: "job-1", jobName: "Nightly" });
  const tree = await RunPage({ params: Promise.resolve({ id: RUN_ID }), searchParams: Promise.resolve({ from }) });
  // Resolve the function components in the returned tree so the props passed down are recorded.
  const { renderToStaticMarkup } = await import("react-dom/server");
  renderToStaticMarkup(tree);
}

it("sends Back to the job the run was opened from", async () => {
  await renderTree("/jobs/job-1");
  expect(mockRunDetails.mock.calls.at(-1)?.[0]).toMatchObject({ back: { href: "/jobs/job-1", label: "Back to job" } });
});

it("falls back to the runs list for an unsafe from", async () => {
  await renderTree("//evil.com");
  expect(mockRunDetails.mock.calls.at(-1)?.[0]).toMatchObject({ back: { href: "/runs", label: "Back to runs" } });
});

it.each([["failed", true, null], ["error", true, null], ["error", false, "Cancellation requested by user"], ["passed", false, null], ["running", false, null], ["blocked", false, null]])("hands a %s run the line that says what broke: %s", async (status, shown, errorDetails) => {
  mockGetRun.mockResolvedValue({ id: RUN_ID, jobId: "job-1", jobName: "Nightly", status, errorDetails });
  const { renderToStaticMarkup } = await import("react-dom/server");
  renderToStaticMarkup(await RunPage({ params: Promise.resolve({ id: RUN_ID }), searchParams: Promise.resolve({}) }));
  expect(Boolean((mockRunDetails.mock.calls.at(-1)?.[0] as { failureLine?: unknown }).failureLine)).toBe(shown);
});
