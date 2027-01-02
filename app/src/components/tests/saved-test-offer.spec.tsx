import { fireEvent, render, screen } from "@testing-library/react";
import { SavedTestOffer } from "./saved-test-offer";
import type { Test } from "./schema";

let mockJob = true;
let mockMonitor = true;
jest.mock("@/hooks/use-rbac-permissions", () => ({
  useJobPermissions: () => ({ canCreateJob: mockJob }),
  useMonitorPermissions: () => ({ canCreateMonitor: mockMonitor }),
}));
const saved = (type: Test["type"]) => ({ id: "t1", title: "Sign in", type }) as Test;
const show = (test?: Test, loading = false, onClose = jest.fn()) => render(<SavedTestOffer test={test} loading={loading} onClose={onClose} />);

beforeEach(() => { mockJob = mockMonitor = true; });

it("names the saved test and offers a job with it, or a monitor", () => {
  const onClose = jest.fn();
  show(saved("browser"), false, onClose);
  expect(screen.getByRole("region", { name: "Test saved" })).toHaveTextContent("Sign inIt runs only when someone presses Run.");
  expect(screen.getByRole("link", { name: "Run it on a schedule" })).toHaveAttribute("href", "/jobs/create/playwright?test=t1");
  expect(screen.getByRole("link", { name: "Use it as a monitor" })).toHaveAttribute("href", "/monitors/create?type=synthetic_test&fromTest=t1");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalled();
});

it("sends a performance test to the k6 form, and offers no monitor", () => {
  show(saved("performance"));
  expect(screen.getByRole("link", { name: "Run it on a schedule" })).toHaveAttribute("href", "/jobs/create/k6?test=t1");
  expect(screen.queryByRole("link", { name: "Use it as a monitor" })).toBeNull();
});

it("offers only what the person may do", () => {
  mockJob = mockMonitor = false;
  show(saved("browser"));
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByText("It runs only when someone presses Run.")).toBeInTheDocument();
});

it("holds its place while the list loads, and is gone for a test that is not in it", () => {
  const { unmount } = show(undefined, true);
  expect(screen.getByRole("region", { name: "Test saved" })).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
  unmount();
  show(undefined, false);
  expect(screen.queryByRole("region")).toBeNull();
});

it("is gone once a job or a monitor uses the test", () => {
  const offer = (used: boolean) => show({ ...saved("browser"), lastResult: { jobs: [], monitors: [], used, latest: null } });
  const { unmount } = offer(false);
  expect(screen.getByRole("region", { name: "Test saved" })).toBeInTheDocument();
  unmount();
  offer(true);
  expect(screen.queryByRole("region")).toBeNull();
});
