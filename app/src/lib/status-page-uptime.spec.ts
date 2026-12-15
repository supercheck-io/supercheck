import { buildUptimeDays, checkUptimePercentage } from "./status-page-uptime";

it("counts actual observations instead of incident days", () => {
  expect(
    checkUptimePercentage([
      { date: "2026-10-19", totalChecks: 1000, successfulChecks: 999 },
    ]),
  ).toBe(99.9);
  expect(checkUptimePercentage([])).toBeNull();
});

it("weights the interval by checks rather than rounding each day to up or down", () => {
  expect(
    checkUptimePercentage([
      { date: "2026-10-18", totalChecks: 900, successfulChecks: 900 },
      { date: "2026-10-19", totalChecks: 100, successfulChecks: 0 },
    ]),
  ).toBe(90);
});

import { combineMonitorDay } from "./status-page-uptime";

describe("combineMonitorDay", () => {
  const up = { weight: 1, totalChecks: 100, successfulChecks: 100 };
  const down = { weight: 1, totalChecks: 100, successfulChecks: 0 };

  it.each(["worst_case", "best_case", "majority_vote", "weighted_average"])("%s: a day with no observed checks is no data, never 100%", (method) => {
    const idle = { weight: 1, totalChecks: 0, successfulChecks: 0 };
    expect(combineMonitorDay([idle, idle], method, 1)).toEqual({ totalChecks: 0, successfulChecks: 0 });
  });
  it("weighted_average ignores an idle monitor on a day another monitor was observed", () => {
    const idle = { weight: 1, totalChecks: 0, successfulChecks: 0 };
    expect(combineMonitorDay([up, idle], "weighted_average", 1)).toEqual({ totalChecks: 10000, successfulChecks: 10000 });
    expect(combineMonitorDay([down, idle], "weighted_average", 1)).toEqual({ totalChecks: 10000, successfulChecks: 0 });
  });
  it("worst_case follows the worst monitor", () => {
    expect(combineMonitorDay([up, down], "worst_case", 1)).toEqual({ totalChecks: 100, successfulChecks: 0 });
  });
  it("best_case follows the best monitor", () => {
    expect(combineMonitorDay([up, down], "best_case", 1)).toEqual({ totalChecks: 100, successfulChecks: 100 });
  });
  it("failureThreshold 2 tolerates a single failing monitor", () => {
    expect(combineMonitorDay([up, down], "worst_case", 2)).toEqual({ totalChecks: 100, successfulChecks: 100 });
    expect(combineMonitorDay([down, down], "worst_case", 2)).toEqual({ totalChecks: 100, successfulChecks: 0 });
  });
  it("weighted_average weights per-monitor ratios, not check volume", () => {
    expect(combineMonitorDay([{ ...up, weight: 3 }, down], "weighted_average", 1)).toEqual({ totalChecks: 10000, successfulChecks: 7500 });
    const busy = { weight: 1, totalChecks: 100, successfulChecks: 100 };
    const quietDown = { weight: 1, totalChecks: 1, successfulChecks: 0 };
    expect(combineMonitorDay([busy, quietDown], "weighted_average", 1).successfulChecks).toBe(5000);
  });
  it("failureThreshold keeps the day up for every method, as the badge does", () => {
    for (const method of ["majority_vote", "best_case", "worst_case"])
      expect(combineMonitorDay([up, down], method, 2)).toEqual({ totalChecks: 100, successfulChecks: 100 });
    // weighted_average keeps its fixed per-day scale, so clean and failing days weigh the same in the 90-day sum.
    expect(combineMonitorDay([up, down], "weighted_average", 2)).toEqual({ totalChecks: 10000, successfulChecks: 10000 });
    expect(combineMonitorDay([up, up], "weighted_average", 1)).toEqual({ totalChecks: 10000, successfulChecks: 10000 });
  });
  it("a clean day keeps the selected monitor's volume, so it weighs like a failing day", () => {
    const small = { weight: 1, totalChecks: 10, successfulChecks: 10 };
    const big = { weight: 1, totalChecks: 100, successfulChecks: 100 };
    expect(combineMonitorDay([small, big], "worst_case", 1)).toEqual({ totalChecks: 10, successfulChecks: 10 });
    expect(combineMonitorDay([{ ...small, successfulChecks: 0 }, big], "worst_case", 1)).toEqual({ totalChecks: 10, successfulChecks: 0 });
    // A monitor with no checks that day never stands in for a clean one.
    expect(combineMonitorDay([{ ...small, totalChecks: 0, successfulChecks: 0 }, big], "worst_case", 1)).toEqual({ totalChecks: 100, successfulChecks: 100 });
    for (const method of ["best_case", "majority_vote", "weighted_average"])
      expect(combineMonitorDay([big, { ...small, totalChecks: 0, successfulChecks: 0 }], method, 1).totalChecks).toBeGreaterThan(0);
    // With no observations at all the day stays empty.
    expect(combineMonitorDay([{ ...small, totalChecks: 0, successfulChecks: 0 }], "best_case", 1)).toEqual({ totalChecks: 0, successfulChecks: 0 });
    // A threshold above the monitor count still picks a monitor.
    expect(combineMonitorDay([small, big], "worst_case", 5).totalChecks).toBeGreaterThan(0);
  });
  it("majority_vote resolves an even tie to the worse monitor", () => {
    expect(combineMonitorDay([up, down], "majority_vote", 1)).toEqual({ totalChecks: 100, successfulChecks: 0 });
  });
  it("a threshold above the monitor count never fails the component", () => {
    expect(combineMonitorDay([down], "worst_case", 2)).toEqual({ totalChecks: 100, successfulChecks: 100 });
  });
  it("a single monitor passes through unchanged", () => {
    expect(combineMonitorDay([down], "best_case", 1)).toEqual({ totalChecks: 100, successfulChecks: 0 });
  });
});

describe("buildUptimeDays", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  type Input = Parameters<typeof buildUptimeDays>[0]["incidents"][number];
  const incident = (over: Partial<Input>): Input => ({
    id: "i1", name: "API errors", impact: "major", status: "resolved",
    createdAt: "2026-11-20T10:00:00Z", resolvedAt: "2026-11-20T12:00:00Z", ...over,
  });
  const day = (days: ReturnType<typeof buildUptimeDays>["days"], date: string) =>
    days.find((entry) => entry.date.toISOString().startsWith(date))!;

  it("manual: green by default, grey only before the component started", () => {
    const { days, uptime } = buildUptimeDays({ now, startedAt: "2026-11-01T08:00:00Z", incidents: [] });
    expect(days).toHaveLength(90);
    expect(day(days, "2026-10-31").level).toBe("nodata");
    expect(day(days, "2026-11-01").level).toBe("operational");
    expect(uptime).toBe(100);
  });

  it("manual: times the component's own status, weighting major fully and partial at 30%", () => {
    const start = "2026-11-21T12:00:00Z"; // a 24-hour window
    const major = buildUptimeDays({ now, startedAt: start, incidents: [incident({ impact: "minor", componentStatus: "major_outage", createdAt: "2026-11-22T00:00:00Z", resolvedAt: "2026-11-22T06:00:00Z" })] });
    expect(major.uptime).toBeCloseTo(75);
    const partial = buildUptimeDays({ now, startedAt: start, incidents: [incident({ impact: "critical", componentStatus: "partial_outage", createdAt: "2026-11-22T00:00:00Z", resolvedAt: "2026-11-22T12:00:00Z" })] });
    expect(partial.uptime).toBeCloseTo(85);
    const degraded = buildUptimeDays({ now, startedAt: start, incidents: [incident({ impact: "critical", componentStatus: "degraded_performance", createdAt: "2026-11-22T00:00:00Z", resolvedAt: "2026-11-22T12:00:00Z" })] });
    expect(degraded.uptime).toBe(100);
    expect(day(degraded.days, "2026-11-22").level).toBe("minor");
  });

  it("manual: an update that left the component operational is not downtime, whatever its impact", () => {
    const { days, uptime } = buildUptimeDays({ now, startedAt: "2026-11-21T12:00:00Z", incidents: [incident({ impact: "critical", componentStatus: "operational", createdAt: "2026-11-22T00:00:00Z", resolvedAt: "2026-11-22T06:00:00Z" })] });
    expect(uptime).toBe(100);
    expect(day(days, "2026-11-22").level).toBe("operational");
  });

  it("manual: older rows without a component status fall back to the impact", () => {
    const { uptime } = buildUptimeDays({ now, startedAt: "2026-11-21T12:00:00Z", incidents: [incident({ impact: "critical", createdAt: "2026-11-22T00:00:00Z", resolvedAt: "2026-11-22T06:00:00Z" })] });
    expect(uptime).toBeCloseTo(75);
  });

  it("manual: a short blip is yellow, an hour of weighted downtime is red, overlaps count once", () => {
    const { days } = buildUptimeDays({
      now,
      startedAt: "2026-01-01T00:00:00Z",
      incidents: [
        incident({ id: "blip", componentStatus: "major_outage", createdAt: "2026-11-18T10:00:00Z", resolvedAt: "2026-11-18T10:01:00Z" }),
        incident({ id: "hour", componentStatus: "major_outage", createdAt: "2026-11-19T10:00:00Z", resolvedAt: "2026-11-19T11:00:00Z" }),
        incident({ id: "dup", componentStatus: "major_outage", createdAt: "2026-11-19T10:30:00Z", resolvedAt: "2026-11-19T11:00:00Z" }),
      ],
    });
    expect(day(days, "2026-11-18").level).toBe("minor");
    expect(day(days, "2026-11-19").level).toBe("critical");
    expect(day(days, "2026-11-19").uptime).toBeCloseTo((1 - 60 / 1440) * 100);
  });

  it("manual: an outage across midnight colours both days; maintenance is blue and not downtime", () => {
    const { days, uptime } = buildUptimeDays({
      now,
      startedAt: "2026-11-21T12:00:00Z",
      incidents: [
        incident({ componentStatus: "major_outage", createdAt: "2026-11-21T22:00:00Z", resolvedAt: "2026-11-22T02:00:00Z" }),
        incident({ id: "m", impact: "none", scheduledFor: "2026-11-22T05:00:00Z", scheduledUntil: "2026-11-22T06:00:00Z", status: "resolved", resolvedAt: "2026-11-22T06:00:00Z" }),
        incident({ id: "future", impact: "none", scheduledFor: "2026-11-25T01:00:00Z", status: "scheduled", resolvedAt: null }),
      ],
    });
    expect(day(days, "2026-11-21").level).toBe("critical");
    expect(day(days, "2026-11-22").level).toBe("critical");
    expect(day(days, "2026-11-22").incidents.map((entry) => entry.level)).toEqual(["critical", "maintenance"]);
    expect(uptime).toBeCloseTo((1 - 4 / 24) * 100);
  });

  it("manual: open incidents run until now; legacy resolved rows end at their last change", () => {
    const open = buildUptimeDays({ now, startedAt: "2026-11-21T12:00:00Z", incidents: [incident({ status: "investigating", componentStatus: "major_outage", createdAt: "2026-11-22T06:00:00Z", resolvedAt: null })] });
    expect(open.uptime).toBeCloseTo(75);
    const legacy = buildUptimeDays({ now, startedAt: "2026-11-21T12:00:00Z", incidents: [incident({ componentStatus: "major_outage", createdAt: "2026-11-22T00:00:00Z", resolvedAt: null, updatedAt: "2026-11-22T06:00:00Z" })] });
    expect(legacy.uptime).toBeCloseTo(75);
  });

  it("manual: a status set by hand colours today only and stays out of uptime", () => {
    const { days, uptime } = buildUptimeDays({ now, startedAt: "2026-11-01T00:00:00Z", incidents: [], currentStatus: "major_outage" });
    expect(day(days, "2026-11-22").level).toBe("critical");
    expect(day(days, "2026-11-21").level).toBe("operational");
    expect(uptime).toBe(100);
  });

  it("monitored: bars follow checks, and a day without checks has no data", () => {
    const { days, uptime } = buildUptimeDays({
      now,
      startedAt: null,
      incidents: [],
      metrics: [
        { date: "2026-11-10", totalChecks: 100, successfulChecks: 100 },
        { date: "2026-11-12", totalChecks: 100, successfulChecks: 50 },
        { date: "2026-11-13", totalChecks: 100, successfulChecks: 0 },
      ],
    });
    expect(["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"].map((date) => day(days, date).level)).toEqual([
      "nodata", "operational", "nodata", "minor", "critical",
    ]);
    expect(days.filter((entry) => entry.level !== "nodata")).toHaveLength(3);
    expect(uptime).toBe(50);
  });

  it("has no uptime before the component starts, or without checks", () => {
    expect(buildUptimeDays({ now, startedAt: "2026-12-01T00:00:00Z", incidents: [] }).uptime).toBeNull();
    expect(buildUptimeDays({ now, startedAt: null, incidents: [], metrics: [] }).uptime).toBeNull();
  });

  it("manual: a reopened incident counts only its open periods, not the resolved gap", () => {
    const { days, uptime } = buildUptimeDays({
      now,
      startedAt: "2026-11-19T12:00:00Z",
      incidents: [incident({
        status: "investigating", componentStatus: "major_outage", createdAt: "2026-11-20T10:00:00Z", resolvedAt: null,
        openIntervals: [["2026-11-20T10:00:00Z", "2026-11-20T12:00:00Z"], ["2026-11-22T11:00:00Z", null]],
      })],
    });
    expect(day(days, "2026-11-21").level).toBe("operational");
    expect(day(days, "2026-11-20").incidents).toHaveLength(1);
    expect(uptime).toBeCloseTo((1 - 3 / 72) * 100);
  });

  it("manual: an incident posted already resolved draws no downtime", () => {
    const { days } = buildUptimeDays({ now, startedAt: "2026-11-01T00:00:00Z", incidents: [incident({ componentStatus: "major_outage", createdAt: "2026-11-21T10:00:00Z", resolvedAt: "2026-11-21T10:00:00Z", openIntervals: [] })] });
    expect(day(days, "2026-11-21").level).toBe("operational");
  });

  it("a non-UTC page zone puts a 21:16 UTC incident on the day the page names", () => {
    // 21:16 UTC on the 5th is 06:16 on the 6th in Asia/Tokyo, where the past-incidents list files it.
    const incidents = [incident({ componentStatus: "major_outage", createdAt: "2026-11-05T21:16:00Z", resolvedAt: "2026-11-05T23:00:00Z" })];
    const tokyo = buildUptimeDays({ now, startedAt: "2026-11-01T00:00:00Z", incidents, timeZone: "Asia/Tokyo" });
    expect(day(tokyo.days, "2026-11-05").level).toBe("operational");
    expect(day(tokyo.days, "2026-11-06").level).toBe("critical");
    expect(day(tokyo.days, "2026-11-06").incidents.map((entry) => entry.id)).toEqual(["i1"]);
    // The bars end on today's page day, and a day key stays a UTC midnight label.
    expect(tokyo.days.at(-1)!.date.toISOString()).toBe("2026-11-22T00:00:00.000Z");
    // The same incident is the 5th's under UTC.
    const utc = buildUptimeDays({ now, startedAt: "2026-11-01T00:00:00Z", incidents });
    expect(day(utc.days, "2026-11-05").level).toBe("critical");
  });

  it("monitored (as the page renders it, no zone): bars and incident markers stay on the stored UTC days", () => {
    const { days } = buildUptimeDays({
      now,
      startedAt: null,
      timeZone: null,
      incidents: [incident({ createdAt: "2026-11-05T21:16:00Z", resolvedAt: "2026-11-05T23:00:00Z" })],
      metrics: [{ date: "2026-11-05", totalChecks: 100, successfulChecks: 90 }],
    });
    // The outage and its aggregate share the UTC day, so the coloured bar carries its incident.
    expect(day(days, "2026-11-05").uptime).toBe(90);
    expect(day(days, "2026-11-05").incidents).toHaveLength(1);
    expect(day(days, "2026-11-06").incidents).toHaveLength(0);
  });
});

