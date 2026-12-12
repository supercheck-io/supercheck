import { renderHook } from "@testing-library/react";
import { useRouter } from "next/navigation";
import { STATUS_PAGE_REFRESH_MS, useAutoRefresh } from "./use-auto-refresh";

const setVisibility = (state: DocumentVisibilityState) =>
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });

jest.mock("next/navigation", () => {
  const router = { refresh: jest.fn() };
  return { useRouter: () => router };
});

const flush = () => Promise.resolve().then(() => Promise.resolve());
const fetchMock = jest.fn();
const setOnline = (online: boolean) => Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock.mockReset().mockResolvedValue({ ok: true });
  global.fetch = fetchMock;
  setOnline(true);
  jest.mocked(useRouter().refresh).mockClear();
  setVisibility("visible");
});
afterEach(() => jest.useRealTimers());

it("refreshes every minute while visible and on return to the tab, never while hidden", async () => {
  const { unmount } = renderHook(() => useAutoRefresh());
  const refresh = jest.mocked(useRouter().refresh);
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS);
  await flush();
  expect(refresh).toHaveBeenCalledTimes(1);

  setVisibility("hidden");
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS * 3);
  expect(refresh).toHaveBeenCalledTimes(1);

  setVisibility("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  expect(refresh).toHaveBeenCalledTimes(2);

  unmount();
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS * 2);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("does nothing when disabled, as in the in-app preview", () => {
  renderHook(() => useAutoRefresh(false));
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS * 2);
  expect(useRouter().refresh).not.toHaveBeenCalled();
});

it("keeps the last good status when offline or when the page answers with an error", async () => {
  renderHook(() => useAutoRefresh());
  setOnline(false);
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS);
  await flush();
  expect(fetchMock).not.toHaveBeenCalled();

  setOnline(true);
  fetchMock.mockResolvedValueOnce({ ok: false, status: 502 });
  window.dispatchEvent(new Event("online"));
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS);
  await flush();
  expect(useRouter().refresh).not.toHaveBeenCalled();
});

it("does not refresh when the tab was hidden or the hook unmounted while the check was in flight", async () => {
  let answer: (v: { ok: boolean }) => void = () => {};
  fetchMock.mockImplementation(() => new Promise((r) => { answer = r; }));
  const { unmount } = renderHook(() => useAutoRefresh());
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS);
  setVisibility("hidden");
  answer({ ok: true });
  await flush();
  expect(useRouter().refresh).not.toHaveBeenCalled();

  setVisibility("visible");
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS);
  unmount();
  answer({ ok: true });
  await flush();
  expect(useRouter().refresh).not.toHaveBeenCalled();
});

it("runs one check at a time and gives up on a stalled one", async () => {
  fetchMock.mockImplementation(() => new Promise(() => {}));
  renderHook(() => useAutoRefresh());
  jest.advanceTimersByTime(STATUS_PAGE_REFRESH_MS);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const { signal } = fetchMock.mock.calls[0][1];
  jest.advanceTimersByTime(10_000);
  expect(signal.aborted).toBe(true);
});
