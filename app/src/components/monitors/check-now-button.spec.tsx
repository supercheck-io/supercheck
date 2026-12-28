import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";

import { CheckNowButton } from "./check-now-button";

jest.mock("sonner", () => ({ toast: { error: jest.fn(), info: jest.fn() } }));

const OLD = "2026-12-01T00:00:00.000Z";
const NEW = "2026-12-01T00:01:00.000Z";
let newest: string | null;
let resultsFail: boolean;
let checkReply: { ok: boolean; json: () => Promise<unknown> };
const onResult = jest.fn();
const posts = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "POST");

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  newest = OLD;
  resultsFail = false;
  checkReply = { ok: true, json: async () => ({ success: true }) };
  global.fetch = jest.fn(async (url: string) => {
    if (url.endsWith("/check")) return checkReply;
    if (resultsFail) return { ok: false };
    return { ok: true, json: async () => ({ data: newest ? [{ checkedAt: newest }] : [] }) };
  }) as never;
});
afterEach(() => jest.useRealTimers());

const show = (disabledReason?: string) => render(<CheckNowButton monitorId="m1" disabledReason={disabledReason} onResult={onResult} />);
const click = async () => {
  await act(async () => fireEvent.click(screen.getByRole("button")));
};
const wait = async (ms: number) => {
  await act(() => jest.advanceTimersByTimeAsync(ms));
};
const button = () => screen.getByRole("button");
/** Nothing is left running: no more requests, toasts or refreshes however long we wait. */
const expectQuiet = async () => {
  const before = [(global.fetch as jest.Mock).mock.calls.length, onResult.mock.calls.length, (toast.info as jest.Mock).mock.calls.length];
  await wait(300_000);
  expect([(global.fetch as jest.Mock).mock.calls.length, onResult.mock.calls.length, (toast.info as jest.Mock).mock.calls.length]).toEqual(before);
};

it("stays busy until a result newer than the click arrives, then asks for a refresh", async () => {
  show();
  await click();
  expect(posts()).toEqual([["/api/monitors/m1/check", { method: "POST" }]]);
  expect(button()).toHaveAttribute("aria-busy", "true");
  await click();
  expect(posts()).toHaveLength(1);

  await wait(3_000);
  expect(button()).toHaveAccessibleName("Checking");
  resultsFail = true;
  await wait(3_000);
  expect(button()).toHaveAccessibleName("Checking");

  resultsFail = false;
  newest = NEW;
  await wait(3_000);
  expect(button()).toHaveAccessibleName("Check now");
  expect(onResult).toHaveBeenCalledTimes(1);
  await expectQuiet();
});

it("counts the first result of a monitor that had none", async () => {
  newest = null;
  show();
  await click();
  await wait(3_000);
  expect(onResult).not.toHaveBeenCalled();
  newest = NEW;
  await wait(3_000);
  expect(onResult).toHaveBeenCalledTimes(1);
});

it.each([
  ["429", "This monitor was checked a moment ago. Try again shortly."],
  ["409", "This monitor is paused. Resume it first."],
])("shows the server's own message for %s and does not wait", async (_status, error) => {
  checkReply = { ok: false, json: async () => ({ error }) };
  show();
  await click();
  expect(toast.error).toHaveBeenCalledWith(error);
  expect(button()).not.toHaveAttribute("aria-busy");
  await expectQuiet();
});

it("has its own words for an error without a message", async () => {
  checkReply = { ok: false, json: async () => { throw new Error("not JSON"); } };
  show();
  await click();
  expect(toast.error).toHaveBeenCalledWith("Could not start the check");
});

it("does not start a check when the newest result cannot be read", async () => {
  resultsFail = true;
  show();
  await click();
  expect(posts()).toHaveLength(0);
  expect(toast.error).toHaveBeenCalledWith("Could not start the check");
});

it("stops waiting after two minutes and says so", async () => {
  show();
  await click();
  await wait(120_000);
  expect(toast.info).toHaveBeenCalledWith("The check is taking longer than usual. The result will appear here.");
  expect(button()).toHaveAccessibleName("Check now");
  expect(onResult).toHaveBeenCalledTimes(1);
  await expectQuiet();
});

it("clears its timers when the page is left while waiting", async () => {
  const { unmount } = show();
  await click();
  unmount();
  await expectQuiet();
  expect(onResult).not.toHaveBeenCalled();
});

it("does not start waiting when the check is accepted after the page was left", async () => {
  let accept!: (value: unknown) => void;
  const fetchMock = global.fetch as jest.Mock;
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: string) => (url.endsWith("/check") ? new Promise((resolve) => (accept = resolve)) : answer(url)));
  const { unmount } = show();
  await click();
  unmount();
  await act(async () => accept(checkReply));
  await expectQuiet();
});

it("says nothing about a refusal that arrives after the page was left", async () => {
  let refuse!: (value: unknown) => void;
  const fetchMock = global.fetch as jest.Mock;
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: string) => (url.endsWith("/check") ? new Promise((resolve) => (refuse = resolve)) : answer(url)));
  const { unmount } = show();
  await click();
  unmount();
  await act(async () => refuse({ ok: false, json: async () => ({ error: "No" }) }));
  expect(toast.error).not.toHaveBeenCalled();
});

it("does nothing when the monitor cannot be checked", async () => {
  show("This monitor is paused. Resume it first.");
  await click();
  expect(global.fetch).not.toHaveBeenCalled();
});

it("starts nothing when the page is left before the newest result was read", async () => {
  let read!: (value: unknown) => void;
  (global.fetch as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (read = resolve)));
  const { unmount } = show();
  await click();
  unmount();
  await act(async () => read({ ok: true, json: async () => ({ data: [] }) }));
  expect(posts()).toHaveLength(0);
});

it("frees the button after two minutes even when a request hangs", async () => {
  (global.fetch as jest.Mock).mockImplementationOnce(() => new Promise(() => {}));
  show();
  await click();
  await wait(120_000);
  expect(button()).toHaveAccessibleName("Check now");
  expect(posts()).toHaveLength(0);
  expect(toast.error).toHaveBeenCalledWith("Could not start the check. Try again.");
  expect(toast.info).not.toHaveBeenCalled();
});
