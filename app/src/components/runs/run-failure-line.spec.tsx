import { render, screen } from "@testing-library/react";

import type { RunFailure } from "@/lib/run-failure";
import { RunFailureLine, RunFailureLineSkeleton } from "./run-failure-line";

const mockLoad = jest.fn();
jest.mock("@/lib/run-failure", () => ({ loadRunFailure: (id: string) => mockLoad(id) }));
jest.mock("@/components/command-center/run-again-button", () => ({ RunAgainButton: ({ jobId }: { jobId: string }) => <button data-job={jobId}>Run again</button> }));

const incident = { id: "i1", title: "Checkout is down", severity: "sev2" as const, assignee: { id: "u1", name: "Ada", image: null } };
const failure: RunFailure = {
  title: "Pay with a saved card", count: { failed: 1, total: 5 }, reason: "Button stayed disabled", line: 42, test: { id: "t1", title: "Checkout" },
  previous: "passed", incidents: [incident], runAgain: { jobId: "j1", jobName: "Nightly" },
};
async function show(more: Partial<RunFailure> | null = {}, actions?: boolean) {
  mockLoad.mockResolvedValue(more && { ...failure, ...more });
  render(<>{await RunFailureLine({ runId: "r1", actions })}</>);
}

it("says what broke, why, who has the incident and what to do", async () => {
  await show();
  const line = screen.getByRole("region", { name: "Why this run failed" });
  expect(line).toHaveTextContent("What broke, 1 of 5 tests failed");
  expect(line).toHaveTextContent("Pay with a saved card");
  expect(line).toHaveTextContent("Why: line 42 of Checkout, passed the time before");
  expect(line).toHaveTextContent("Button stayed disabled");
  expect(line).toHaveTextContent("SEV2 incident open");
  expect(screen.getByRole("link", { name: "Open incident Checkout is down: Ada has it" })).toHaveAttribute("href", "/incidents/i1");
  expect(screen.getByRole("link", { name: "Open test" })).toHaveAttribute("href", "/playground/t1");
  expect(screen.getByRole("button", { name: "Run again" })).toHaveAttribute("data-job", "j1");
});

it("leaves out what is not known or not allowed", async () => {
  await show({ count: null, line: null, previous: null, test: null, incidents: [], runAgain: null });
  expect(screen.getByText("Why")).toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(screen.queryByText(/incident open/)).not.toBeInTheDocument();
});

it("names a test once when its script has the same name, and says when it failed before", async () => {
  await show({ test: { id: "t1", title: "Pay with a saved card" }, previous: "failed", incidents: [{ ...incident, assignee: null }, incident] });
  expect(screen.getByText("Why: line 42, also failed the time before")).toBeInTheDocument();
  expect(screen.getByText("SEV2 incident open, 1 more")).toBeInTheDocument();
  expect(screen.getByText("Nobody has it")).toBeInTheDocument();
});

it("says so when the run failed as a whole, or the reason could not be read", async () => {
  await show({ title: null, count: null });
  expect(screen.getByText("The whole run")).toBeInTheDocument();
  await show({ title: null, count: null, reason: null });
  expect(screen.getByText("Not known")).toBeInTheDocument();
  expect(screen.getByText("The reason could not be read.")).toBeInTheDocument();
});

it("has no buttons or links in the notification view", async () => {
  await show({}, false);
  expect(screen.getByText("Ada has it")).toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("shows report text as text", async () => {
  await show({ reason: "<img src=x onerror=alert(1)>" });
  expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
  expect(document.querySelector("img")).toBeNull();
});

it("renders nothing for a run that did not fail", async () => {
  await show(null);
  expect(document.body).toHaveTextContent(/^$/);
});

it("says that it is loading", () => {
  render(<RunFailureLineSkeleton />);
  expect(screen.getByRole("region", { name: "Why this run failed" })).toHaveAttribute("aria-busy", "true");
  expect(screen.getByText("Reading the report")).toBeInTheDocument();
});

it.each([true, false])("keeps the same room on a phone while it loads (buttons: %s)", async (actions) => {
  render(<RunFailureLineSkeleton actions={actions} />);
  await show({}, actions);
  const [loading, loaded] = screen.getAllByRole("region", { name: "Why this run failed" });
  expect(loaded.className).toBe(loading.className);
  expect(loading).toHaveClass(actions ? "min-h-48.5" : "min-h-37.5");
});
