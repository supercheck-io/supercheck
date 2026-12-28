import { formatCheckedAgo, formatSince, formatSpan } from "./monitor-detail-format";

const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime();

describe("monitor detail time text", () => {
  it("formats how long a state lasted", () => {
    expect(formatSpan(20_000)).toBe("<1m");
    expect(formatSpan(12 * 60_000)).toBe("12m");
    expect(formatSpan((4 * 60 + 12) * 60_000)).toBe("4h 12m");
    expect(formatSpan((3 * 24 + 4) * 3_600_000)).toBe("3d 4h");
    expect(formatSpan(-5)).toBe("<1m");
  });

  it("counts seconds, then minutes, since the last check", () => {
    expect(formatCheckedAgo(new Date(NOW - 20_000), NOW)).toBe("20s ago");
    expect(formatCheckedAgo(new Date(NOW + 5_000), NOW)).toBe("0s ago");
    expect(formatCheckedAgo(new Date(NOW - 5 * 60_000), NOW)).toBe("5m ago");
  });

  it("gives the clock time for today and adds the date for an earlier day", () => {
    expect(formatSince(new Date(2026, 11, 10, 10, 42), NOW)).toBe("10:42 AM");
    expect(formatSince(new Date(2026, 11, 8, 9, 5), NOW)).toBe("Dec 8, 9:05 AM");
  });
});
