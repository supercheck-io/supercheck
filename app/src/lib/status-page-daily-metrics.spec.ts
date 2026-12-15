import { withDailyMetrics } from "./status-page-daily-metrics";

jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/monitor-aggregation-service", () => ({
  monitorAggregationService: { getCheckCountsForMonitors: jest.fn(), getRawCycleCountsForDays: jest.fn() },
}));

const { db: mockDb } = jest.requireMock("@/utils/db") as {
  db: { select: jest.Mock };
};
const { monitorAggregationService: mockAggregation } = jest.requireMock(
  "@/lib/monitor-aggregation-service",
) as {
  monitorAggregationService: { getCheckCountsForMonitors: jest.Mock; getRawCycleCountsForDays: jest.Mock };
};

/** A drizzle-like chain: every builder method returns itself and awaiting it yields the queued rows. */
const chain = (rows: unknown[]) => {
  const c: Record<string, unknown> = {};
  for (const method of ["from", "innerJoin", "where", "groupBy"])
    c[method] = jest.fn(() => c);
  c.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve);
  return c;
};

/**
 * One `withDailyMetrics` call runs three selects in this order: the historical aggregates, the combined-
 * aggregate lookup inside notExists(), and the component/monitor links.
 */
const queueSelects = (historical: unknown[], links: unknown[]) => {
  mockDb.select
    .mockReturnValueOnce(chain(historical))
    .mockReturnValueOnce(chain([]))
    .mockReturnValueOnce(chain(links))
    // Monitor creation dates, for the days that need a raw read.
    .mockReturnValueOnce(chain([...new Set((links as { monitorId: string }[]).map((l) => l.monitorId))].map((id) => ({ id, createdAt: new Date("2025-01-01") }))));
};
const raw = (monitorId: string, day: string, total: number, up: number) => ({ monitorId, day, total, up });

const component = {
  id: "c1",
  aggregationMethod: "worst_case",
  failureThreshold: 1,
};
const link = (monitorId: string) => ({
  componentId: "c1",
  monitorId,
  weight: 1,
});
const counts = (totalChecks: number, successfulChecks: number) => ({
  totalChecks,
  successfulChecks,
});

describe("withDailyMetrics days without an aggregate row", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-03-01T00:00:05Z") });
    jest.resetAllMocks();
    mockAggregation.getRawCycleCountsForDays.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const stored = (monitorId: string, date: string) => ({ componentId: "c1", monitorId, weight: 1, date, totalChecks: 100, successfulChecks: 100 });

  it("reads raw counts only for the (monitor, day) pairs with no aggregate row", async () => {
    queueSelects([stored("m1", "2026-02-28")], [link("m1"), link("m2")]);
    mockAggregation.getCheckCountsForMonitors.mockResolvedValue(new Map());
    mockAggregation.getRawCycleCountsForDays.mockResolvedValue([raw("m2", "2026-02-28", 20, 18)]);

    const [result] = await withDailyMetrics([component]);

    const pairs = mockAggregation.getRawCycleCountsForDays.mock.calls[0][0] as { monitorId: string; day: string }[];
    expect(pairs).toContainEqual({ monitorId: "m2", day: "2026-02-28" });
    expect(pairs).not.toContainEqual({ monitorId: "m1", day: "2026-02-28" });
    // worst_case over m1 (stored 100/100) and m2 (raw 20/18) follows m2.
    expect(result.dailyMetrics.find((day) => day.date === "2026-02-28")).toEqual({ date: "2026-02-28", ...counts(20, 18) });
  });

  it("fills a missed older day from raw checks, like the monitor page", async () => {
    queueSelects([stored("m1", "2026-02-28")], [link("m1")]);
    mockAggregation.getCheckCountsForMonitors.mockResolvedValue(new Map());
    mockAggregation.getRawCycleCountsForDays.mockResolvedValue([raw("m1", "2026-02-25", 12, 9)]);

    const [result] = await withDailyMetrics([component]);

    expect(result.dailyMetrics.find((day) => day.date === "2026-02-25")).toEqual({ date: "2026-02-25", ...counts(12, 9) });
  });

  it("adds no bar for a monitor with zero checks that day", async () => {
    queueSelects([], [link("m1"), link("m2")]);
    mockAggregation.getCheckCountsForMonitors.mockResolvedValue(new Map());
    mockAggregation.getRawCycleCountsForDays.mockResolvedValue([raw("m1", "2026-02-28", 0, 0), raw("m2", "2026-02-28", 20, 18)]);

    // best_case: a zero-check bar would win the day, so its absence is visible in the combined counts.
    const [result] = await withDailyMetrics([{ ...component, aggregationMethod: "best_case" }]);

    expect(result.dailyMetrics.find((day) => day.date === "2026-02-28")).toEqual({ date: "2026-02-28", ...counts(20, 18) });
  });

  it("asks for nothing while every day is covered from the monitor's creation on", async () => {
    const days = Array.from({ length: 90 }, (_, i) => new Date(Date.parse("2026-03-01T00:00:00Z") - (i + 1) * 86_400_000).toISOString().slice(0, 10));
    queueSelects(days.map((d) => stored("m1", d)), [link("m1")]);
    mockAggregation.getCheckCountsForMonitors.mockResolvedValue(new Map());

    await withDailyMetrics([component]);

    expect(mockAggregation.getRawCycleCountsForDays.mock.calls[0][0]).toEqual([]);
  });
});
