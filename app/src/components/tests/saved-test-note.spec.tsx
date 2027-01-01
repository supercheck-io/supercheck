import { fireEvent, render, screen } from "@testing-library/react";
import { SavedTestNote, savedTestUrl } from "./saved-test-note";
import type { Test } from "./schema";

const mockReplace = jest.fn();
let mockSearch = "";
let mockCanJob = true;
let mockCanMonitor = true;
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace: mockReplace }), useSearchParams: () => new URLSearchParams(mockSearch) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({
  useJobPermissions: () => ({ canCreateJob: mockCanJob }),
  useMonitorPermissions: () => ({ canCreateMonitor: mockCanMonitor }),
}));

const tests = [
  { id: "t1", title: "Customer can sign in", type: "browser" },
  { id: "t2", title: "Checkout under load", type: "performance" },
] as Test[];

beforeEach(() => {
  mockReplace.mockClear();
  mockSearch = savedTestUrl("t1").split("?")[1]!;
  mockCanJob = true;
  mockCanMonitor = true;
});

it("says that the saved test does not run by itself, and offers a schedule and a monitor", () => {
  render(<SavedTestNote tests={tests} />);
  const note = screen.getByRole("region", { name: "Saved test" });
  expect(note).toHaveTextContent("Customer can sign in");
  expect(note).toHaveTextContent("It runs only when someone presses Run.");
  expect(screen.getByRole("link", { name: "Run it on a schedule" })).toHaveAttribute("href", "/jobs/create/playwright?test=t1");
  expect(screen.getByRole("link", { name: "Use it as a monitor" })).toHaveAttribute("href", "/monitors/create?type=synthetic_test&fromTest=t1");
});

it("sends a performance test to the k6 form and does not offer it as a monitor", () => {
  mockSearch = "saved=t2";
  render(<SavedTestNote tests={tests} />);
  expect(screen.getByRole("link", { name: "Run it on a schedule" })).toHaveAttribute("href", "/jobs/create/k6?test=t2");
  expect(screen.queryByRole("link", { name: "Use it as a monitor" })).toBeNull();
});

it("closes by taking the test out of the address", () => {
  render(<SavedTestNote tests={tests} />);
  fireEvent.click(screen.getByRole("button", { name: "Close this message" }));
  expect(mockReplace).toHaveBeenCalledWith("/tests", { scroll: false });
});

it.each(["", "saved=other-project"])("shows nothing for the address ?%s", (search) => {
  mockSearch = search;
  const { container } = render(<SavedTestNote tests={tests} />);
  expect(container).toBeEmptyDOMElement();
});

it("offers only what the person may create", () => {
  mockCanJob = false;
  const { rerender } = render(<SavedTestNote tests={tests} />);
  expect(screen.queryByText(/Put it on a schedule/)).toBeNull();
  expect(screen.getAllByRole("link")).toHaveLength(1);
  mockCanMonitor = false;
  rerender(<SavedTestNote tests={[...tests]} />);
  expect(screen.queryByRole("link")).toBeNull();
});
