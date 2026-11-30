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
jest.mock("@/components/runs/run-details", () => ({ RunDetails: () => null }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));

const RUN_ID = "018f0000-0000-7000-8000-000000000001";

// SC-374: the run page shows only the active project's runs; alert links use /notification-run instead.
it("loads the run within the active project", async () => {
  mockGetRun.mockResolvedValue({ id: RUN_ID, jobId: null, jobName: "Nightly" });
  await RunPage({ params: Promise.resolve({ id: RUN_ID }) });
  expect(mockGetRun).toHaveBeenCalledWith(RUN_ID, { projectId: "p-active" });
});

it("renders not found when the run is in another project", async () => {
  mockGetRun.mockResolvedValue(null);
  await expect(RunPage({ params: Promise.resolve({ id: RUN_ID }) })).rejects.toThrow("NEXT_NOT_FOUND");
});
