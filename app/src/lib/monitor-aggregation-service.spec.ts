/** @jest-environment node */
import { monitorAggregationService, chunkWholePeriods, hourlyLookbackStart } from "./monitor-aggregation-service";
import type { SQL } from "drizzle-orm";

const mockOrderBy = jest.fn();
const mockWhere = jest.fn<{ orderBy: typeof mockOrderBy }, [SQL]>(() => ({
  orderBy: mockOrderBy,
}));
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(() => ({ from: jest.fn(() => ({ where: mockWhere })) })),
  },
}));

const periodStart = new Date("2026-10-01T00:00:00Z");
function row(
  location: string | null,
  totalChecks = 10,
  successfulChecks = totalChecks,
  day = 1,
) {
  return {
    location,
    periodStart: new Date(`2026-10-${String(day).padStart(2, "0")}T00:00:00Z`),
    totalChecks,
    successfulChecks,
    totalResponseMs: totalChecks * 100,
    avgResponseMs: 100,
    p95ResponseMs: 150,
    updatedAt: periodStart,
  };
}
const read = (location?: "eu-central" | null) =>
  monitorAggregationService.getAggregatedMetrics(
    "monitor-id",
    "daily",
    periodStart,
    new Date("2026-10-03T00:00:00Z"),
    location,
  );

describe("aggregate period precedence", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([null, undefined])(
    "uses combined rows once and legacy location rows for other periods (%s)",
    async (location) => {
      mockOrderBy.mockResolvedValue([
        row(null, 20),
        row("eu-central"),
        row("us-east"),
        row("eu-central", 10, 8, 2),
        row("us-east", 10, 10, 2),
      ]);
      expect(await read(location)).toMatchObject({
        uptimePercentage: 95,
        successfulChecks: 38,
        avgResponseMs: 100,
        // Rows without a stored histogram contribute their p95 point (bucket midpoint, within 2.5%).
        p95ResponseMs: 149,
        totalChecks: 40,
        // Newest daily row starts 2026-10-02, so aggregates reach the end of that day.
        coveredTo: new Date("2026-10-03T00:00:00Z"),
      });
    },
  );

  it("does not filter all-locations reads to combined rows", async () => {
    mockOrderBy.mockResolvedValue([row("eu-central")]);
    const result = await read(null);
    expect(result.totalChecks).toBe(10);
    // Execute the WHERE SQL against the real table metadata, rather than inspect mock call counts.
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const query = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]);
    expect(query.sql).not.toContain('"location" IS NULL');
  });

  it("preserves explicit location filtering", async () => {
    mockOrderBy.mockResolvedValue([row("eu-central", 10, 8)]);
    expect((await read("eu-central")).uptimePercentage).toBe(80);
    const { PgDialect } = await import("drizzle-orm/pg-core");
    expect(
      new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]).params,
    ).toContain("eu-central");
  });
});

describe("chunkWholePeriods", () => {
  const row = (monitorId: string, day: number, location: string) => ({
    monitorId, periodType: "daily", periodStart: new Date(day * 86_400_000), location,
  });
  const periodsOf = (chunk: ReturnType<typeof row>[]) => new Set(chunk.map((r) => `${r.monitorId}|${r.periodStart.getTime()}`));

  it("never splits the locations of a period across statements", () => {
    const rows = Array.from({ length: 10 }, (_, day) => ["a", "b", "c"].map((l) => row("m", day, l))).flat();
    const chunks = chunkWholePeriods(rows, 7);
    expect(chunks.flat()).toHaveLength(30);
    expect(chunks.map((c) => c.length)).toEqual([6, 6, 6, 6, 6]);
    for (const chunk of chunks) for (const key of periodsOf(chunk)) {
      const all = rows.filter((r) => `${r.monitorId}|${r.periodStart.getTime()}` === key).length;
      expect(chunk.filter((r) => `${r.monitorId}|${r.periodStart.getTime()}` === key)).toHaveLength(all);
    }
  });

  it("groups interleaved rows and gives an oversized period its own statement", () => {
    const rows = [row("m", 1, "a"), row("m", 2, "a"), row("m", 1, "b"), row("m", 3, "a"), row("m", 3, "b"), row("m", 3, "c")];
    expect(chunkWholePeriods(rows, 2).map((c) => c.map((r) => `${r.periodStart.getTime() / 86_400_000}${r.location}`))).toEqual([
      ["1a", "1b"], ["2a"], ["3a", "3b", "3c"],
    ]);
    expect(chunkWholePeriods([], 5)).toEqual([]);
  });
});

describe("hourlyLookbackStart", () => {
  const now = new Date("2026-10-10T12:00:00Z");
  const hoursBack = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const dailyStart = new Date("2026-10-03T00:00:00Z");
  it("looks back 24h when the previous hour is already aggregated", () => {
    expect(hourlyLookbackStart(now, hoursBack(1))).toEqual(hoursBack(24));
  });
  it("extends back to the newest hourly row after an outage", () => {
    expect(hourlyLookbackStart(now, hoursBack(72))).toEqual(hoursBack(72));
  });
  it("floors at the UTC midnight the daily lookback starts at, also with no hourly rows", () => {
    expect(hourlyLookbackStart(now, hoursBack(24 * 20))).toEqual(dailyStart);
    expect(hourlyLookbackStart(now, null)).toEqual(dailyStart);
  });
});
