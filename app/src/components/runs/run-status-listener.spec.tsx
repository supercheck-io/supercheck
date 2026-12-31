import { act, render } from "@testing-library/react";
import { useCallback, useState } from "react";
import { RunStatusListener } from "./run-status-listener";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn(), dismiss: jest.fn() },
}));
const refresh = jest.fn();
// Stable like Next's router, so a re-render alone does not re-run the listener's effect.
jest.mock("next/navigation", () => {
  const router = { refresh: () => refresh() };
  return { useRouter: () => router };
});

const recheckSession = jest.fn();
jest.mock("@/utils/auth-client", () => {
  // Stable like Better Auth's, so a re-render alone does not re-run the listener's effect.
  const session = { refetch: () => recheckSession() };
  return { useSession: () => session };
});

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

  it("refreshes the page on every connection: the stream sends no state, so a run that ended before it opened would stay running", () => {
    refresh.mockClear();
    render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onopen?.());
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => latest().onerror?.(new Event("error")));
    act(() => jest.advanceTimersByTime(2000));
    act(() => latest().onopen?.());
    expect(refresh).toHaveBeenCalledTimes(2);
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

  it("keeps backing off, and refreshes ever more slowly, when the stream drops after other runs' events", () => {
    refresh.mockClear();
    render(<RunStatusListener runId="run-1" status="running" />);
    const opens: number[] = [];
    let elapsed = 0;
    for (let i = 0; i < 8; i++) {
      const current = latest();
      act(() => current.onopen?.());
      act(() => current.onmessage?.({ data: JSON.stringify({ runId: "other-run", status: "running" }) } as MessageEvent));
      act(() => current.onerror?.(new Event("error")));
      const count = MockEventSource.instances.length;
      let waited = 0;
      while (MockEventSource.instances.length === count) {
        act(() => jest.advanceTimersByTime(1000));
        waited += 1000;
      }
      elapsed += waited;
      opens.push(waited);
    }
    expect(opens).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
    // One refresh per reopen, never more often than the backoff allows.
    expect(refresh.mock.calls.length).toBeLessThanOrEqual(8);
    expect(elapsed).toBeGreaterThanOrEqual(150000);
  });

  it("checks the session when the stream is refused again, not when it only dropped once", () => {
    recheckSession.mockClear();
    render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onopen?.());
    act(() => jest.advanceTimersByTime(30000));
    act(() => latest().onerror?.(new Event("error")));
    expect(recheckSession).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(2000));
    act(() => latest().onerror?.(new Event("error")));
    expect(recheckSession).toHaveBeenCalledTimes(1);
  });

  it("gives up after repeated failures without a connection that stayed up", () => {
    refresh.mockClear();
    render(<RunStatusListener runId="run-1" status="running" />);
    for (let i = 0; i < 10; i++) {
      act(() => latest().onerror?.(new Event("error")));
      act(() => jest.advanceTimersByTime(30000));
    }
    const count = MockEventSource.instances.length;
    expect(count).toBe(11);
    act(() => latest().onerror?.(new Event("error")));
    act(() => jest.advanceTimersByTime(60000));
    expect(MockEventSource.instances).toHaveLength(count);
    // One last refresh, so a run that finished during the outage is shown.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("clears the failure count after a connection that stayed up", () => {
    render(<RunStatusListener runId="run-1" status="running" />);
    for (let i = 0; i < 9; i++) {
      act(() => latest().onerror?.(new Event("error")));
      act(() => jest.advanceTimersByTime(30000));
    }
    act(() => latest().onopen?.());
    act(() => jest.advanceTimersByTime(30000));
    for (let i = 0; i < 10; i++) {
      const count = MockEventSource.instances.length;
      act(() => latest().onerror?.(new Event("error")));
      act(() => jest.advanceTimersByTime(30000));
      expect(MockEventSource.instances).toHaveLength(count + 1);
    }
  });

  it("resets the backoff after a connection that stayed up", () => {
    render(<RunStatusListener runId="run-1" status="running" />);
    for (const delay of [2000, 4000]) {
      const current = latest();
      act(() => current.onerror?.(new Event("error")));
      act(() => jest.advanceTimersByTime(delay));
    }
    const current = latest();
    act(() => current.onopen?.());
    act(() => jest.advanceTimersByTime(30000));
    act(() => current.onerror?.(new Event("error")));
    const count = MockEventSource.instances.length;
    act(() => jest.advanceTimersByTime(2000));
    expect(MockEventSource.instances).toHaveLength(count + 1);
  });

  it("refreshes again after a terminal event in case the first refresh was stale", () => {
    refresh.mockClear();
    render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onmessage?.({ data: JSON.stringify({ runId: "run-1", status: "passed" }) } as MessageEvent));
    act(() => jest.advanceTimersByTime(600));
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(60000));
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("keeps the terminal refreshes when a stale refresh shows a non-final status", () => {
    refresh.mockClear();
    const { rerender, unmount } = render(<RunStatusListener runId="run-1" status="queued" />);
    act(() => latest().onmessage?.({ data: JSON.stringify({ runId: "run-1", status: "passed" }) } as MessageEvent));
    rerender(<RunStatusListener runId="run-1" status="running" />);
    act(() => jest.advanceTimersByTime(60000));
    expect(refresh).toHaveBeenCalledTimes(3);
    unmount();
  });

  it("stops the terminal refreshes for a different run", () => {
    refresh.mockClear();
    const { rerender, unmount } = render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onmessage?.({ data: JSON.stringify({ runId: "run-1", status: "passed" }) } as MessageEvent));
    rerender(<RunStatusListener runId="run-2" status="running" />);
    act(() => jest.advanceTimersByTime(60000));
    expect(refresh).not.toHaveBeenCalled();
    unmount();
  });

  it("stops the terminal refreshes once the page shows the final status or unmounts", () => {
    refresh.mockClear();
    const { rerender, unmount } = render(<RunStatusListener runId="run-1" status="running" />);
    act(() => latest().onmessage?.({ data: JSON.stringify({ runId: "run-1", status: "passed" }) } as MessageEvent));
    act(() => jest.advanceTimersByTime(600));
    rerender(<RunStatusListener runId="run-1" status="passed" />);
    act(() => jest.advanceTimersByTime(60000));
    expect(refresh).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("still refreshes after a terminal event when the parent's callback changes with the status", () => {
    refresh.mockClear();
    // Like run-details: the callback stores the status and depends on it, so it changes on every update.
    function Parent() {
      const [current, setCurrent] = useState("running");
      const onStatusUpdate = useCallback((next: string) => {
        if (next !== current) setCurrent(next);
      }, [current]);
      return <RunStatusListener runId="run-1" status="running" onStatusUpdate={onStatusUpdate} />;
    }
    render(<Parent />);
    const opened = MockEventSource.instances.length;
    act(() => latest().onmessage?.({ data: JSON.stringify({ runId: "run-1", status: "passed" }) } as MessageEvent));
    act(() => jest.advanceTimersByTime(600));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(MockEventSource.instances).toHaveLength(opened);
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
