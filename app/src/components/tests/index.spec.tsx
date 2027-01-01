import { render, screen } from "@testing-library/react";
import Tests from "./index";

let mockCanCreate = true;
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/hooks/use-tests", () => ({
  useTests: () => ({ tests: [], isLoading: false, isRestoring: false, error: null, invalidate: jest.fn() }),
}));
jest.mock("@/hooks/use-rbac-permissions", () => ({
  useTestPermissions: () => ({ canCreateTest: mockCanCreate }),
}));
jest.mock("./saved-test-note", () => ({ SavedTestNote: () => null }));
jest.mock("./columns", () => ({ columns: [] }));
jest.mock("./data-table", () => ({ DataTable: () => <div data-testid="table" /> }));

afterEach(() => { mockCanCreate = true; });

it("offers Create test to someone who may create", () => {
  render(<Tests />);
  expect(screen.getByRole("button", { name: "Create test" })).toBeEnabled();
});

it("tells a viewer who can create instead of offering the button", () => {
  mockCanCreate = false;
  render(<Tests />);
  expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Create test" })).not.toBeInTheDocument();
});
