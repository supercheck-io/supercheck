import { fireEvent, render, screen } from "@testing-library/react";
import { AvailabilityBarChart, AvailabilityTooltip, availabilityState, formatPointTime, summaryText } from "./AvailabilityBarChart";

describe("availabilityState", () => {
  it.each([
    [{ total: 4, up: 4 }, "up"],
    [{ total: 4, up: 3 }, "partial"],
    [{ total: 4, up: 0 }, "down"],
    [{ total: 0, up: 0 }, "none"],
    [{ total: 0, up: 0, outside: "created" as const }, "outside"],
  ])("%p is %p", (point, state) => {
    expect(availabilityState(point)).toBe(state);
  });
});

describe("formatPointTime", () => {
  it("shows a bucket as a range and a single check as a time", () => {
    const t = new Date(2026, 11, 3, 14, 0).getTime();
    expect(formatPointTime({ t, end: t + 15 * 60_000 })).toBe("Dec 3, 2:00 PM – 2:15 PM");
    expect(formatPointTime({ t, end: t + 12 * 3_600_000 })).toBe("Dec 3, 2:00 PM – Dec 4, 2:00 AM");
    expect(formatPointTime({ t })).toBe("Dec 3, 2:00 PM");
  });

  it("names the end date when a bucket ends at midnight", () => {
    const t = new Date(2026, 11, 3, 18, 0).getTime();
    expect(formatPointTime({ t, end: t + 6 * 3_600_000 })).toBe("Dec 3, 6:00 PM – Dec 4, 12:00 AM");
  });
});

describe("summaryText", () => {
  it("counts visible bars and reports outside buckets apart", () => {
    expect(summaryText([{ state: "outside" }, { state: "up" }])).toBe("1 bars: 1 up. 1 earlier period has no data.");
    expect(summaryText([{ state: "outside" }, { state: "outside" }, { state: "down" }])).toBe("1 bars: 1 down. 2 earlier periods have no data.");
  });
});

describe("AvailabilityBarChart", () => {
  const t = Date.now() - 3_600_000;

  it("shows a skeleton while the first range loads", () => {
    render(<AvailabilityBarChart data={[]} loading />);
    expect(screen.getByLabelText("Loading availability")).toBeInTheDocument();
  });

  it("reserves the legend rows while loading with the same min-height as the real legend", () => {
    const { container, rerender } = render(<AvailabilityBarChart data={[]} loading />);
    const reserved = container.querySelector("div[aria-hidden=true][class*=min-h]");
    expect(reserved).not.toBeNull();
    const heightClasses = (el: Element) => Array.from(el.classList).filter((c) => c.includes("min-h"));
    const loadingClasses = heightClasses(reserved as Element);
    expect(loadingClasses.length).toBeGreaterThan(0);
    // The placeholder keeps one text line on wide screens, where the min-height is off.
    expect(reserved).toHaveClass("text-[11px]");
    expect(reserved?.textContent).not.toBe("");
    rerender(<AvailabilityBarChart data={[{ t, end: t + 60_000, total: 1, up: 1 }]} />);
    const legendRow = screen.getByLabelText("Legend").parentElement as Element;
    expect(heightClasses(legendRow)).toEqual(loadingClasses);
  });

  it("offers a retry when loading fails", () => {
    const onRetry = jest.fn();
    render(<AvailabilityBarChart data={[]} error="Couldn't load this range." onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load this range.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("treats a range of empty buckets as empty, not as downtime", () => {
    render(
      <AvailabilityBarChart
        data={[{ t, end: t + 60_000, total: 0, up: 0 }]}
        empty={{ heading: "No checks in this range", hint: "This monitor is paused." }}
      />,
    );
    expect(screen.getByText("No checks in this range")).toBeInTheDocument();
    expect(screen.queryByLabelText("Legend")).toBeNull();
  });

  it("labels the states present, in words, with the start label and Now", () => {
    render(
      <AvailabilityBarChart
        data={[
          { t, end: t + 60_000, total: 2, up: 2 },
          { t: t + 60_000, end: t + 120_000, total: 0, up: 0 },
          { t: t + 120_000, end: t + 180_000, total: 2, up: 0 },
        ]}
        startLabel="24h ago"
        description="Uptime per 15 minutes, last 24 hours"
        stale
      />,
    );
    const legend = screen.getByLabelText("Legend");
    expect(legend).toHaveTextContent("Up");
    expect(legend).toHaveTextContent("Down");
    expect(legend).toHaveTextContent("No checks");
    expect(legend).not.toHaveTextContent("Some failed");
    expect(screen.getByText("24h ago")).toBeInTheDocument();
    expect(screen.getByText("Now")).toBeInTheDocument();
    expect(screen.getByText("Uptime per 15 minutes, last 24 hours")).toBeInTheDocument();
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.getByText("3 bars: 1 up, 1 down, 1 no checks.")).toHaveClass("sr-only");
  });
});

describe("AvailabilityTooltip", () => {
  const t = new Date(2026, 11, 3, 14, 0).getTime();

  it("shows a bucket's range, status in words, uptime and checks", () => {
    render(<AvailabilityTooltip point={{ t, end: t + 15 * 60_000, total: 3, up: 2 }} />);
    expect(screen.getByText("Dec 3, 2:00 PM – 2:15 PM")).toBeInTheDocument();
    expect(screen.getByText("Some failed")).toBeInTheDocument();
    expect(screen.getByText("66.66%")).toBeInTheDocument();
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
  });

  it("says why a bucket is empty instead of showing a status", () => {
    const { rerender } = render(<AvailabilityTooltip point={{ t, end: t + 60_000, total: 0, up: 0 }} />);
    expect(screen.getByText("No checks")).toBeInTheDocument();
    expect(screen.getByText("No counted checks: paused, in maintenance, or none due.")).toBeInTheDocument();
    expect(screen.queryByText("Uptime")).toBeNull();
    rerender(<AvailabilityTooltip point={{ t, end: t + 60_000, total: 0, up: 0, outside: "created" }} />);
    expect(screen.getByText("Before this monitor was created.")).toBeInTheDocument();
    rerender(<AvailabilityTooltip point={{ t, end: t + 60_000, total: 0, up: 0, outside: "retention" }} />);
    expect(screen.getByText("Past retention: no longer kept.")).toBeInTheDocument();
  });

  it("shows a single ping with its location and no bucket counts", () => {
    render(<AvailabilityTooltip point={{ t, total: 1, up: 0, locationName: "Frankfurt", locationFlag: "🇩🇪" }} />);
    expect(screen.getByText("Dec 3, 2:00 PM")).toBeInTheDocument();
    expect(screen.getByText("Down")).toBeInTheDocument();
    expect(screen.getByText(/Frankfurt/)).toBeInTheDocument();
    expect(screen.queryByText("Checks up")).toBeNull();
  });
});
