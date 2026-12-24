import { fireEvent, render, screen } from "@testing-library/react";

const refetch = jest.fn();
let mockTest: { data?: object; isLoading: boolean; error: (Error & { status?: number }) | null };
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ ...mockTest, refetch }) }));
jest.mock("next/navigation", () => ({ useParams: () => ({ id: "test-1" }) }));
jest.mock("@/components/playground", () => ({ __esModule: true, default: () => <div>Editor</div> }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));

import PlaygroundPage from "./page";

beforeEach(() => refetch.mockClear());

it("offers a retry when the test cannot be loaded, instead of saying it does not exist", () => {
  mockTest = { isLoading: false, error: Object.assign(new Error("Failed to fetch test"), { status: 500 }) };
  render(<PlaygroundPage />);
  expect(screen.queryByText("Test Not Found")).not.toBeInTheDocument();
  expect(screen.getByText("Failed to load test")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalledTimes(1);
});

it("says the test does not exist for a 404", () => {
  mockTest = { isLoading: false, error: Object.assign(new Error("Test not found"), { status: 404 }) };
  render(<PlaygroundPage />);
  expect(screen.getByText("Test Not Found")).toBeInTheDocument();
});

it("opens the editor for a loaded test", () => {
  mockTest = { data: { id: "test-1", title: "Checkout", type: "browser", script: "" }, isLoading: false, error: null };
  render(<PlaygroundPage />);
  expect(screen.getByText("Editor")).toBeInTheDocument();
});
