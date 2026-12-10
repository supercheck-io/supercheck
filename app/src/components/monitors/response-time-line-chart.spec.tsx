import { fireEvent, render, screen } from "@testing-library/react";
import { formatRunDuration } from "./heartbeat-format";
import { niceAxis, ResponseTimeBarChart, ResponseTimeTooltip, timeTicks } from "./response-time-line-chart";

describe("ResponseTimeBarChart states", () => {
  it("shows a skeleton while loading", () => {
    render(<ResponseTimeBarChart data={[]} loading />);
    expect(screen.getByLabelText("Loading response times")).toBeInTheDocument();
  });

  it("offers a retry on error", () => {
    const onRetry = jest.fn();
    render(<ResponseTimeBarChart data={[]} error="Couldn't load this range." onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("is empty when every bucket is a gap (no NaN axis)", () => {
    render(
      <ResponseTimeBarChart
        data={[{ name: "10:00", time: null, total: 0, up: 0 }]}
        empty={{ heading: "No response times in this range", hint: "Only checks that were up have a response time." }}
      />,
    );
    expect(screen.getByText("No response times in this range")).toBeInTheDocument();
  });

  it("still draws the chart, with its red markers, when every check in the range failed", () => {
    render(
      <ResponseTimeBarChart
        data={[{ name: "10:00", time: null, total: 3, up: 0 }, { name: "11:00", time: null, total: 2, up: 0 }]}
        empty={{ heading: "No response times in this range", hint: "Only checks that were up have a response time." }}
      />,
    );
    expect(screen.queryByText("No response times in this range")).not.toBeInTheDocument();
    expect(screen.getByText(/Red dots: periods with failed checks\./)).toBeInTheDocument();
  });

  it("explains the dashed line when first token is drawn", () => {
    render(<ResponseTimeBarChart data={[{ name: "10:00", time: 120, firstToken: 40 }]} description="Average of up checks per hour." showFirstToken />);
    expect(screen.getByText("Average of up checks per hour. Solid: total time. Dashed: first token.")).toBeInTheDocument();
  });
});

describe("ResponseTimeTooltip", () => {
  const show = (payload: object) => render(<ResponseTimeTooltip active payload={[{ payload: payload as never }]} />);

  it("formats the value with the caller's formatter, so a run duration reads like the Last run stat", () => {
    render(<ResponseTimeTooltip active payload={[{ payload: { name: "14:00", time: 248_000 } as never }]} formatValue={formatRunDuration as (ms: number) => string} />);
    expect(screen.getByText("4 min 08 s")).toBeInTheDocument();
  });

  it("shows a bucket's average, first token and checks", () => {
    show({ name: "14:00", fullDate: "Dec 3, 14:00 – 14:15", time: 240, firstToken: 80.4, total: 3, up: 2 });
    expect(screen.getByText("Dec 3, 14:00 – 14:15")).toBeInTheDocument();
    expect(screen.getByText("Average")).toBeInTheDocument();
    expect(screen.getByText("240 ms")).toBeInTheDocument();
    expect(screen.getByText("80 ms")).toBeInTheDocument();
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
  });

  it("reads seconds from a second up, like the stat cards", () => {
    show({ name: "14:00", time: 1250, firstToken: 1500, total: 1, up: 1 });
    expect(screen.getByText("1.25 s")).toBeInTheDocument();
    expect(screen.getByText("1.50 s")).toBeInTheDocument();
  });

  it("says a bucket of failed checks has no up response, and an empty one has none", () => {
    const { unmount } = show({ name: "14:00", time: null, total: 2, up: 0 });
    expect(screen.getByText("No up checks")).toBeInTheDocument();
    unmount();
    const { unmount: unmountNoLatency } = show({ name: "14:00", time: null, total: 1, up: 1 });
    expect(screen.getByText("No latency recorded")).toBeInTheDocument();
    expect(screen.queryByText("No up checks")).toBeNull();
    unmountNoLatency();
    show({ name: "14:00", time: null, total: 0, up: 0 });
    expect(screen.getByText("None")).toBeInTheDocument();
  });

  it("shows a single run's status", () => {
    show({ name: "14:00", time: 5000, isUp: false });
    expect(screen.getByText("Response")).toBeInTheDocument();
    expect(screen.getByText("Down")).toBeInTheDocument();
  });

  it("renders nothing when inactive", () => {
    const { container } = render(<ResponseTimeTooltip active={false} payload={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("niceAxis", () => {
  it("starts at 0 and ends on a round number above the data, with up to 5 steps", () => {
    expect(niceAxis(240)).toEqual({ top: 250, ticks: [0, 50, 100, 150, 200, 250] });
    expect(niceAxis(980)).toEqual({ top: 1000, ticks: [0, 200, 400, 600, 800, 1000] });
    expect(niceAxis(1730)).toEqual({ top: 2000, ticks: [0, 500, 1000, 1500, 2000] });
    // Whole-ms steps, so an all-zero series never repeats "0 ms" down the axis.
    expect(niceAxis(0)).toEqual({ top: 5, ticks: [0, 1, 2, 3, 4, 5] });
    expect(niceAxis(0.4)).toEqual({ top: 5, ticks: [0, 1, 2, 3, 4, 5] });
    // A 2.5 ms step would print its 2.5 and 7.5 lines as "3 ms" and "8 ms".
    expect(niceAxis(12)).toEqual({ top: 15, ticks: [0, 5, 10, 15] });
  });

  it("always covers the largest value", () => {
    for (const max of [3, 17, 99, 101, 640, 1001, 4999, 120_000]) expect(niceAxis(max).top).toBeGreaterThanOrEqual(max);
  });
});

describe("timeTicks", () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();

  it("ticks 24h every 3 hours on the local clock", () => {
    const ticks = timeTicks("24h", at(3, 14), at(4, 14));
    expect(ticks.map((t) => new Date(t).getHours())).toEqual([15, 18, 21, 0, 3, 6, 9, 12]);
  });

  it("ticks 7d every 12 hours", () => {
    const ticks = timeTicks("7d", at(3, 14), at(10, 14));
    expect(new Set(ticks.map((t) => new Date(t).getHours()))).toEqual(new Set([0, 12]));
    expect(ticks).toHaveLength(14);
  });

  // Run with TZ=America/New_York to exercise the DST change; in UTC it checks the boundaries only.
  it("keeps 7d ticks on local 00:00 and 12:00 across the March DST change", () => {
    const ticks = timeTicks("7d", new Date(2026, 2, 6, 14).getTime(), new Date(2026, 2, 11, 14).getTime());
    expect(new Set(ticks.map((t) => new Date(t).getHours()))).toEqual(new Set([0, 12]));
  });

  it("ticks 30d once a day, so a date never repeats", () => {
    const ticks = timeTicks("30d", at(1, 6), at(30, 6));
    const days = ticks.map((t) => new Date(t).getDate());
    expect(days).toEqual([...new Set(days)]);
    expect(days).toHaveLength(29);
  });
});

describe("response chart axes", () => {
  it("draws a timed series with maintenance bands and failed markers without errors", () => {
    const t0 = new Date(2026, 11, 3, 0).getTime();
    const data = Array.from({ length: 24 }, (_, i) => ({ name: `${i}`, t: t0 + i * 3_600_000, time: 100 + i, total: 4, up: i === 5 ? 3 : 4 }));
    render(<ResponseTimeBarChart data={data} range="24h" maintenance={[{ start: t0 + 2 * 3_600_000, end: t0 + 4 * 3_600_000 }]} title="Latency" />);
    expect(screen.getByText("Latency")).toBeInTheDocument();
    expect(screen.getByText(/Red dots: periods with failed checks\. Shaded: maintenance\./)).toBeInTheDocument();
  });

  it("shades maintenance inside the newest bucket when the axis runs to now", () => {
    const t0 = new Date(2026, 11, 3, 0).getTime();
    const data = [{ name: "a", t: t0, time: 10, total: 2, up: 2 }, { name: "b", t: t0 + 3_600_000, time: 12, total: 2, up: 2 }];
    render(<ResponseTimeBarChart data={data} range="24h" until={t0 + 7_200_000} maintenance={[{ start: t0 + 4_000_000, end: t0 + 5_000_000 }]} />);
    expect(screen.getByText(/Shaded: maintenance\./)).toBeInTheDocument();
  });

  it("does not mention failures or maintenance when there are none", () => {
    const t0 = new Date(2026, 11, 3, 0).getTime();
    render(<ResponseTimeBarChart data={[{ name: "a", t: t0, time: 10, total: 2, up: 2 }, { name: "b", t: t0 + 3_600_000, time: 12, total: 2, up: 2 }]} range="24h" />);
    expect(screen.queryByText(/Red dots/)).toBeNull();
    expect(screen.queryByText(/Shaded/)).toBeNull();
  });
});
