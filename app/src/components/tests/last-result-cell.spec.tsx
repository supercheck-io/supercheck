import { act, render, screen } from "@testing-library/react";

import type { TestLastResult } from "@/lib/test-last-result";
import { LastResultCell, lastResultRank } from "./last-result-cell";

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
});

const at = () => new Date(Date.now() - 2 * 60 * 60_000).toISOString();
const result = (over: Partial<TestLastResult> = {}): TestLastResult =>
  ({ jobs: ["Nightly", "Smoke"], monitors: [], used: true, latest: { outcome: "passed", at: at(), href: "/runs/r1" }, ...over });

it("links the result to its run, and names the jobs to keyboard and screen reader users", async () => {
  render(<LastResultCell result={result()} />);
  const link = screen.getByRole("link", { name: "Passed 2h ago" });
  expect(link).toHaveAttribute("href", "/runs/r1");
  act(() => link.focus());
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Jobs: Nightly, Smoke");
  expect(link).toHaveAccessibleDescription(/Jobs: Nightly, Smoke/);
});

it("says failed in words, and has no link for someone who may not open the run", () => {
  render(<LastResultCell result={result({ latest: { outcome: "failed", at: at(), href: null } })} />);
  expect(screen.getByText("Failed")).toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("still names the jobs by keyboard when there is no result yet", async () => {
  render(<LastResultCell result={result({ latest: null, jobs: ["a", "b", "c", "d", "e", "f", "g"], monitors: ["Sign-in"] })} />);
  act(() => screen.getByText("No recent result").parentElement!.focus());
  const tooltip = await screen.findByRole("tooltip");
  expect(tooltip).toHaveTextContent("Jobs: a, b, c, d, e and 2 more");
  expect(tooltip).toHaveTextContent("Monitor: Sign-in");
});

it("links a run that recorded no result for the test, without a guess", () => {
  render(<LastResultCell result={result({ latest: { outcome: "unknown", at: at(), href: "/runs/r1" } })} />);
  expect(screen.getByRole("link", { name: "No result 2h ago" })).toBeInTheDocument();
});

it("says when nothing uses the test, and when the results could not be loaded", () => {
  const { rerender } = render(<LastResultCell result={result({ used: false, jobs: [], latest: null })} />);
  expect(screen.getByText("Not scheduled")).toBeInTheDocument();
  rerender(<LastResultCell result={null} />);
  expect(screen.getByText("Unavailable")).toBeInTheDocument();
});

it("says no more than it may when names are hidden", () => {
  render(<LastResultCell result={result({ jobs: [], latest: null })} />);
  expect(screen.getByText("No recent result").parentElement).not.toHaveAttribute("tabindex");
});

it("ranks problems first and unknown last", () => {
  const of = (outcome: "passed" | "failed" | "unknown") => lastResultRank(result({ latest: { outcome, at: at(), href: null } }));
  expect([of("failed"), of("unknown"), of("passed"), lastResultRank(result({ latest: null })), lastResultRank(result({ used: false })), lastResultRank(null)]).toEqual([0, 1, 2, 3, 4, undefined]);
});
