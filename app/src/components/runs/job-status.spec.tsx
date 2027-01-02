import { act, render, screen } from "@testing-library/react";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { JobStatus } from "./job-status";

const source = { readyState: 0, close: jest.fn(), onmessage: null as null | ((e: { data: string }) => void), onerror: null as null | ((e: unknown) => void) };
const original = global.EventSource;
beforeEach(() => {
  source.close.mockClear();
  global.EventSource = Object.assign(jest.fn(() => source), { CONNECTING: 0, OPEN: 1, CLOSED: 2 }) as unknown as typeof EventSource;
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  global.EventSource = original;
  jest.restoreAllMocks();
});

it("keeps following a run while the browser reconnects", () => {
  render(<JobStatus runId="r1" initialStatus="running" />);
  source.readyState = 0;
  act(() => source.onerror!({}));
  expect(source.close).not.toHaveBeenCalled();
  act(() => source.onmessage!({ data: JSON.stringify({ status: "passed" }) }));
  expect(screen.getByText("Passed")).toBeInTheDocument();
});

it("gives up on a stream the server refused", () => {
  render(<JobStatus runId="r1" initialStatus="running" />);
  source.readyState = 2;
  act(() => source.onerror!({}));
  expect(source.close).toHaveBeenCalled();
});
