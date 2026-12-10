import { withDailyMetrics } from "./status-page-daily-metrics";

jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/monitor-aggregation-service", () => ({
  monitorAggregationService: { getCheckCountsForMonitors: jest.fn() },
}));

const { db: mockDb } = jest.requireMock("@/utils/db") as {
  db: { select: jest.Mock };
};
const { monitorAggregationService: mockAggregation } = jest.requireMock(
  "@/lib/monitor-aggregation-service",
) as {
  monitorAggregationService: { getCheckCountsForMonitors: jest.Mock };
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
    .mockReturnValueOnce(chain(links));
};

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

describe("withDailyMetrics yesterday fallback", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-03-01T00:00:05Z") });
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("reads yesterday's counts for a monitor with no daily row, and only for it", async () => {
    queueSelects(
      [
        {
          componentId: "c1",
          monitorId: "m1",
          weight: 1,
          date: "2026-02-28",
          totalChecks: 100,
          successfulChecks: 100,
        },
      ],
      [link("m1"), link("m2")],
    );
    mockAggregation.getCheckCountsForMonitors
      .mockResolvedValueOnce(new Map([["m1", counts(10, 9)], ["m2", counts(5, 5)]]))
      .mockResolvedValueOnce(new Map([["m2", counts(20, 18)]]));

    const [result] = await withDailyMetrics([component]);

    expect(mockAggregation.getCheckCountsForMonitors).toHaveBeenCalledTimes(2);
    const yesterdayCall = mockAggregation.getCheckCountsForMonitors.mock.calls[1];
    expect(yesterdayCall[0]).toEqual(["m2"]);
    expect((yesterdayCall[1] as Date).toISOString()).toBe(
      "2026-02-28T00:00:00.000Z",
    );
    // Judged as of now (a cycle straddling midnight is whole), counted up to midnight exclusive.
    expect((yesterdayCall[2] as Date).getTime()).toBeGreaterThan(Date.parse("2026-03-01T00:00:00.000Z"));
    expect((yesterdayCall[3] as Date).toISOString()).toBe(
      "2026-03-01T00:00:00.000Z",
    );
    expect(
      result.dailyMetrics.find((day) => day.date === "2026-02-28"),
    ).toEqual({ date: "2026-02-28", ...counts(20, 18) });
  });

  it("keeps the stored daily row without a second count query", async () => {
    queueSelects(
      [
        {
          componentId: "c1",
          monitorId: "m1",
          weight: 1,
          date: "2026-02-28",
          totalChecks: 100,
          successfulChecks: 100,
        },
      ],
      [link("m1")],
    );
    mockAggregation.getCheckCountsForMonitors.mockResolvedValueOnce(
      new Map([["m1", counts(10, 9)]]),
    );

    const [result] = await withDailyMetrics([component]);

    expect(mockAggregation.getCheckCountsForMonitors).toHaveBeenCalledTimes(1);
    expect(
      result.dailyMetrics.find((day) => day.date === "2026-02-28"),
    ).toEqual({ date: "2026-02-28", ...counts(100, 100) });
  });

  it("adds no yesterday bar for a monitor with zero checks", async () => {
    queueSelects([], [link("m1"), link("m2")]);
    mockAggregation.getCheckCountsForMonitors
      .mockResolvedValueOnce(new Map([["m1", counts(4, 4)], ["m2", counts(4, 4)]]))
      .mockResolvedValueOnce(
        new Map([
          ["m1", counts(0, 0)],
          ["m2", counts(20, 18)],
        ]),
      );

    // best_case: a zero-check bar would win the day, so its absence is visible in the combined counts.
    const [result] = await withDailyMetrics([
      { ...component, aggregationMethod: "best_case" },
    ]);

    expect(
      result.dailyMetrics.find((day) => day.date === "2026-02-28"),
    ).toEqual({ date: "2026-02-28", ...counts(20, 18) });
  });

  it("treats the previous UTC date as yesterday just after midnight, across a month boundary", async () => {
    queueSelects([], [link("m1")]);
    mockAggregation.getCheckCountsForMonitors
      .mockResolvedValueOnce(new Map([["m1", counts(10, 10)]]))
      .mockResolvedValueOnce(new Map([["m1", counts(20, 20)]]));

    const [result] = await withDailyMetrics([component]);

    const yesterdayCall = mockAggregation.getCheckCountsForMonitors.mock.calls[1];
    expect((yesterdayCall[1] as Date).toISOString()).toBe(
      "2026-02-28T00:00:00.000Z",
    );
    expect(result.dailyMetrics.map((day) => day.date)).toEqual(
      expect.arrayContaining(["2026-02-28", "2026-03-01"]),
    );
  });
});
