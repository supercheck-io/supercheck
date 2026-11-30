import MonitorDetailsPage, { generateMetadata } from "./page";

const mockSelect = jest.fn();
const mockNotFound = jest.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});

jest.mock("@/utils/db", () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));
jest.mock("next/navigation", () => ({ notFound: () => mockNotFound() }));
jest.mock("@/components/monitors/monitor-detail-client", () => ({ MonitorDetailClient: () => null }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));

const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
});

it.each(["abc", "0"])("treats %p as not found without querying the database", async (id) => {
  await expect(generateMetadata(params(id))).resolves.toEqual({ title: "Monitor Not Found | Supercheck" });
  await expect(MonitorDetailsPage(params(id))).rejects.toThrow("NEXT_NOT_FOUND");
  expect(mockNotFound).toHaveBeenCalled();
  expect(mockSelect).not.toHaveBeenCalled();
});
