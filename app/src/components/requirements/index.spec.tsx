import { fireEvent, render, screen, within } from "@testing-library/react";
import Requirements from "./index";

const useRequirementsMock = jest.fn();
const requirementById = jest.fn();
jest.mock("@/hooks/use-requirements", () => ({
  useRequirements: () => useRequirementsMock(),
  useRequirement: (id: string | null) => ({ data: id ? requirementById(id) : undefined }),
  useRequirementMutations: () => ({ deleteRequirement: { mutateAsync: jest.fn() } }),
  REQUIREMENT_LINKED_TESTS_QUERY_KEY: ["requirement-linked-tests"],
}));
let stats: { total: number; coveragePercent: number; atRiskCount: number } | undefined;
jest.mock("@/hooks/use-requirements-stats", () => ({ useRequirementsStats: () => ({ data: stats }) }));
jest.mock("@/hooks/use-tags", () => ({ useTags: () => ({ tags: [] }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({
  useRequirementPermissions: () => ({
    canCreateRequirement: true,
    canEditRequirement: true,
    canDeleteRequirement: true,
  }),
}));
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: [], isPending: false, isFetching: false }),
  useIsRestoring: () => false,
}));
jest.mock("@/actions/requirements", () => ({ getLinkedTests: jest.fn() }));
let search = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(search),
}));
jest.mock("./columns", () => ({ columns: [] }));
jest.mock("./data-table", () => ({ DataTable: () => <div data-testid="table" /> }));
jest.mock("./requirement-test-data-table", () => ({ __esModule: true, default: () => null }));
jest.mock("./requirement-test-columns", () => ({ createRequirementTestColumns: () => [] }));
jest.mock("./documents-list", () => ({ __esModule: true, default: () => null }));

const base = { requirements: [], isLoading: false, isRestoring: false, error: null, refetch: jest.fn() };

it("says how much is covered by passing tests, and what is at risk", () => {
  useRequirementsMock.mockReturnValue(base);
  const text = (next: typeof stats) => {
    stats = next;
    const view = render(<Requirements />);
    const found = view.container.querySelector("h1")!.parentElement!.nextElementSibling!.textContent;
    view.unmount();
    stats = undefined;
    return found;
  };
  expect(text({ total: 8, coveragePercent: 63, atRiskCount: 2 })).toBe("63% covered by passing tests, 2 high priority at risk");
  expect(text({ total: 8, coveragePercent: 100, atRiskCount: 0 })).toBe("100% covered by passing tests");
  expect(text({ total: 0, coveragePercent: 0, atRiskCount: 0 })).toBe("What your product must do, and the tests that prove it");
  expect(text(undefined)).toBe("What your product must do, and the tests that prove it");
});

it("shows an error with Retry instead of an empty table when the load fails", () => {
  const refetch = jest.fn();
  useRequirementsMock.mockReturnValue({ ...base, error: new Error("boom"), refetch });
  render(<Requirements />);
  expect(screen.getByRole("alert")).toHaveTextContent("boom");
  expect(screen.queryByTestId("table")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalled();
});

it("gives the delete confirm action a legible destructive variant, not red text on red", async () => {
  search = "id=req-1";
  useRequirementsMock.mockReturnValue({
    ...base,
    requirements: [
      {
        id: "req-1",
        title: "Checkout",
        description: null,
        priority: "high",
        tags: [],
        externalId: null,
        externalUrl: null,
        externalProvider: null,
        createdAt: new Date(2026, 10, 24).toISOString(),
        updatedAt: null,
        coverageStatus: "covered",
        linkedTestCount: 0,
        passedTestCount: 0,
        failedTestCount: 0,
      },
    ],
  });
  render(<Requirements />);

  // Sheet header Delete opens the single confirmation.
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(await screen.findAllByRole("alertdialog")).toHaveLength(1);

  const confirmDialog = (
    await screen.findByText(/unlink all associated tests/)
  ).closest('[role="alertdialog"]') as HTMLElement;
  const confirm = within(confirmDialog).getByRole("button", { name: "Delete" });
  expect(confirm.className).not.toContain("text-destructive-foreground");
  expect(confirm.className).toContain("bg-destructive");
  expect(confirm.className).toContain("text-white");

  search = "";
});

describe("date and time", () => {
  // Some engines join date and time without a separator when toLocaleDateString
  // is given time fields (SC-402); force that so a formatter that routes time
  // through it fails the assertion below.
  beforeEach(() => {
    search = "id=req-1";
    jest.spyOn(Date.prototype, "toLocaleDateString").mockReturnValue("Nov 243:38 AM");
  });
  afterEach(() => {
    jest.restoreAllMocks();
    search = "";
  });

  it("keeps a separator between the day and the hour in the Created timestamp", () => {
    const created = new Date(2026, 10, 24, 3, 38);
    useRequirementsMock.mockReturnValue({
      ...base,
      requirements: [
        {
          id: "req-1",
          title: "Checkout",
          description: null,
          priority: "high",
          tags: [],
          externalId: null,
          externalUrl: null,
          externalProvider: null,
          createdAt: created.toISOString(),
          updatedAt: null,
          coverageStatus: "covered",
          linkedTestCount: 0,
          passedTestCount: 0,
          failedTestCount: 0,
        },
      ],
    });
    render(<Requirements />);
    expect(
      screen.getByText(
        created.toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }),
      ),
    ).toBeInTheDocument();
  });
});

it("opens a deep-linked requirement that is beyond the list cap by fetching it on its own", () => {
  const row = (id: string, title: string) => ({
    id, title, description: null, priority: "high", tags: [], externalId: null, externalUrl: null, externalProvider: null,
    createdAt: new Date(2026, 10, 24).toISOString(), updatedAt: null, coverageStatus: "covered", linkedTestCount: 0, passedTestCount: 0, failedTestCount: 0,
  });
  search = "id=req-9999";
  useRequirementsMock.mockReturnValue({ ...base, requirements: Array.from({ length: 500 }, (_, i) => row(`req-${i}`, `Req ${i}`)) });
  requirementById.mockReturnValue(row("req-9999", "Beyond the cap"));
  render(<Requirements />);
  expect(requirementById).toHaveBeenCalledWith("req-9999");
  expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  search = "";
});

it("renders a beyond-the-cap deep link from the real detail response shape", () => {
  search = "id=req-9999";
  useRequirementsMock.mockReturnValue({
    ...base,
    requirements: Array.from({ length: 500 }, (_, i) => ({
      id: `req-${i}`, title: `Req ${i}`, description: null, priority: "high", tags: [], externalId: null, externalUrl: null, externalProvider: null,
      createdAt: null, updatedAt: null, coverageStatus: "covered", linkedTestCount: 0, passedTestCount: 0, failedTestCount: 0,
    })),
  });
  // GET /api/requirements/:id: coverage object, tag names, no coverageStatus.
  requirementById.mockReturnValue({
    id: "req-9999", title: "Beyond the cap", description: null, priority: "high", tags: ["billing"], externalId: null, externalUrl: null,
    testIds: [], coverage: { status: "failing", linkedTestCount: 2, passedTestCount: 1, failedTestCount: 1, lastEvaluatedAt: null },
    createdAt: null, updatedAt: null,
  });
  render(<Requirements />);
  expect(screen.getByText("Failing")).toBeInTheDocument();
  // A long title without a space wraps in its field instead of leaving the sheet.
  expect(screen.getByText("Beyond the cap", { selector: "p" })).toHaveClass("[overflow-wrap:anywhere]");
  search = "";
});
