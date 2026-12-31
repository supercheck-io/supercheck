import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getLinkedTests } from "@/actions/requirements";
import Requirements from "./index";

const mockRequirement = {
  id: "req-1", title: "Checkout", description: null, priority: "high", tags: [], externalId: null, externalUrl: null, externalProvider: null,
  createdAt: "2026-11-24T00:00:00.000Z", updatedAt: null, coverageStatus: "covered", linkedTestCount: 3, passedTestCount: 3, failedTestCount: 0,
};
const mockRequirements = [mockRequirement];
const mockTags: never[] = [];
jest.mock("@/hooks/use-requirements", () => ({
  useRequirements: () => ({ requirements: mockRequirements, isLoading: false, isRestoring: false, error: null, refetch: jest.fn() }),
  useRequirement: () => ({ data: undefined }),
  useRequirementMutations: () => ({ deleteRequirement: { mutateAsync: jest.fn() } }),
  REQUIREMENT_LINKED_TESTS_QUERY_KEY: ["requirement-linked-tests"],
}));
jest.mock("@/hooks/use-requirements-stats", () => ({ useRequirementsStats: () => ({ data: undefined }) }));
jest.mock("@/hooks/use-tags", () => ({ useTags: () => ({ tags: mockTags }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({ useRequirementPermissions: () => ({ canCreateRequirement: true, canEditRequirement: true, canDeleteRequirement: true }) }));
jest.mock("@/actions/requirements", () => ({ getLinkedTests: jest.fn() }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }), useSearchParams: () => new URLSearchParams("id=req-1") }));
jest.mock("./columns", () => ({ columns: [] }));
jest.mock("./data-table", () => ({ DataTable: () => null }));
jest.mock("./requirement-test-data-table", () => ({ RequirementTestDataTable: () => null }));
jest.mock("./requirement-test-columns", () => ({ createRequirementTestColumns: () => [] }));
jest.mock("./documents-list", () => ({ DocumentsList: () => null }));

async function openTests(status: "success" | "error") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><Requirements /></QueryClientProvider>);
  await waitFor(() => expect(client.getQueryState(["requirement-linked-tests", "req-1"])?.status).toBe(status));
  const tab = screen.getByRole("tab", { name: /tests/i });
  fireEvent.mouseDown(tab, { button: 0 });
  await waitFor(() => expect(tab).toHaveAttribute("aria-selected", "true"));
}

it("control: says so when no test is linked", async () => {
  jest.mocked(getLinkedTests).mockResolvedValue([]);
  await openTests("success");
  expect(screen.getByText("No tests linked")).toBeInTheDocument();
});

it("does not say that no test is linked when they could not be read", async () => {
  jest.mocked(getLinkedTests).mockRejectedValue(new Error("Failed to load linked tests"));
  await openTests("error");
  expect(screen.queryByText("No tests linked")).not.toBeInTheDocument();
});
