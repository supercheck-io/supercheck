import { labelRunTrend } from "./chart-data";

describe("labelRunTrend", () => {
  it("labels only the first run of each day on the axis but keeps full tooltip times", () => {
    const labels = labelRunTrend([
      { date: "2026-10-03T08:05:00" },
      { date: "2026-10-03T14:30:00" },
      { date: "2026-10-04T09:00:00" },
      { date: null },
    ]);
    expect(labels.map((l) => l.tickLabel)).toEqual(["Oct 3", "", "Oct 4", ""]);
    expect(labels.map((l) => l.tooltipLabel)).toEqual([
      "Oct 3, 08:05", "Oct 3, 14:30", "Oct 4, 09:00", "",
    ]);
  });
});
