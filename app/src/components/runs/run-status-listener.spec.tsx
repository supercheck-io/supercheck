import { act, render } from "@testing-library/react";
import { RunStatusListener } from "./run-status-listener";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn(), dismiss: jest.fn() },
}));
const refresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

class MockEventSource {
  static instances: MockEventSource[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }
}

function latest() {
  return MockEventSource.instances[MockEventSource.instances.length - 1];
}

describe("RunStatusListener reconnects after a stream error", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    MockEventSource.instances = [];
    global.EventSource = MockEventSource as unknown as typeof EventSource;
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    consoleError.mockRestore();
  });

  it("reconnects with 2s, 4s, 8s, 16s and a capped 30s backoff", () => {
    render(<RunStatusListener runId="run-1" status="running" />);
    expect(MockEventSource.instances).toHaveLength(1);

    for (const delay of [2000, 4000, 8000, 16000, 30000]) {
      const current = latest();
      act(() => current.onerror?.(new Event("error")));
      expect(current.closed).toBe(true);

      const count = MockEventSource.instances.length;
      act(() => jest.advanceTimersByTime(delay - 1));
      expect(MockEventSource.instances).toHaveLength(count);
      act(() => jest.advanceTimersByTime(1));
      expect(MockEventSource.instances).toHaveLength(count + 1);
    }
  });

  it("refreshes the page when a reconnect opens, but not on the first connection", () => {
    refresh.mockClear();
    render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onopen?.());
    expect(refresh).not.toHaveBeenCalled();
    act(() => latest().onerror?.(new Event("error")));
    act(() => jest.advanceTimersByTime(2000));
    act(() => latest().onopen?.());
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps backing off when a reconnect opens and drops without a message", () => {
    render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onerror?.(new Event("error")));
    act(() => jest.advanceTimersByTime(2000));
    act(() => latest().onopen?.());
    act(() => latest().onerror?.(new Event("error")));
    const count = MockEventSource.instances.length;
    act(() => jest.advanceTimersByTime(2000));
    expect(MockEventSource.instances).toHaveLength(count);
    act(() => jest.advanceTimersByTime(2000));
    expect(MockEventSource.instances).toHaveLength(count + 1);
  });

  it("stops reconnecting once the run reaches a terminal status", () => {
    render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onerror?.(new Event("error")));
    act(() => jest.advanceTimersByTime(2000));
    expect(MockEventSource.instances).toHaveLength(2);

    act(() =>
      latest().onmessage?.({
        data: JSON.stringify({ runId: "run-1", status: "passed" }),
      } as MessageEvent)
    );
    expect(latest().closed).toBe(true);

    act(() => jest.advanceTimersByTime(60000));
    expect(MockEventSource.instances).toHaveLength(2);
  });

  it("stops reconnecting on unmount", () => {
    const { unmount } = render(
      <RunStatusListener runId="run-1" status="running" />
    );
    act(() => latest().onerror?.(new Event("error")));
    unmount();

    act(() => jest.advanceTimersByTime(60000));
    expect(MockEventSource.instances).toHaveLength(1);
  });
});
