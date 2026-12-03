/** @jest-environment node */
// Chart buckets of the monitor detail page: bucket widths and the shared check counter. The query paths run
// against PostgreSQL in monitor-history.db.spec.ts.
jest.mock("@/utils/db", () => ({ db: {} }));
import catalog from "@/lib/billing/plan-catalog.json";
import { countChecksBy, HISTORY_RANGES, pickBucketMs, type CheckRow } from "./monitor-aggregation-service";

const MIN = 60_000;
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1) + minutes * MIN);
const row = (minutes: number, location: string, isUp: boolean, extra: Partial<CheckRow> = {}): CheckRow => ({
  checkedAt: at(minutes),
  location,
  isUp,
  responseTimeMs: isUp ? 100 : null,
  isStatusChange: false,
  executionGroupId: null,
  ...extra,
});

describe("pickBucketMs", () => {
  it("gives about a hundred bars per range", () => {
    expect(HISTORY_RANGES["24h"] / pickBucketMs("24h", 1)).toBe(96);
    expect(HISTORY_RANGES["7d"] / pickBucketMs("7d", 1)).toBe(84);
    expect(HISTORY_RANGES["30d"] / pickBucketMs("30d", 1)).toBe(120);
  });

  it("never goes narrower than the check interval, so a sparse monitor has no false gaps", () => {
    expect(pickBucketMs("24h", 60)).toBe(60 * MIN);
    expect(pickBucketMs("24h", 20)).toBe(30 * MIN);
    expect(pickBucketMs("7d", 240)).toBe(360 * MIN);
    expect(pickBucketMs("30d", 5000)).toBe(1440 * MIN);
    expect(pickBucketMs("24h", null)).toBe(15 * MIN);
  });

  it("uses widths that hourly aggregates roll up into whole (an hour or more divides a day)", () => {
    for (const range of ["7d", "30d"] as const) {
      for (const interval of [1, 60, 90, 200, 400, 800]) {
        const width = pickBucketMs(range, interval);
        expect(width % (60 * MIN)).toBe(0);
        expect((1440 * MIN) % width).toBe(0);
      }
    }
  });
});

describe("countChecksBy", () => {
  const hour = (t: number) => Math.floor(t / (60 * MIN)) * 60 * MIN;
  const noPolicy = () => null;

  it("counts single-region checks per bucket and skips those outside", () => {
    const rows = [row(0, "eu", true), row(5, "eu", false), row(65, "eu", true), row(200, "eu", false)];
    const counts = countChecksBy(rows, noPolicy, (t) => (t < at(120).getTime() ? hour(t) : null));
    expect([...counts.entries()]).toEqual([
      [at(0).getTime(), { total: 2, up: 1 }],
      [at(60).getTime(), { total: 1, up: 1 }],
    ]);
  });

  it("counts a multi-region cycle once by the region rule, or that region's rows with a location", () => {
    const policy = () => ({ strategy: "all" as const, threshold: 100, expected: ["eu", "us"] });
    const rows = [
      row(0, "eu", true, { executionGroupId: "c1" }),
      row(1, "us", false, { executionGroupId: "c1" }),
      row(10, "eu", true, { executionGroupId: "c2" }),
      row(11, "us", true, { executionGroupId: "c2" }),
    ];
    const now = at(600).getTime();
    expect(countChecksBy(rows, policy, hour, now).get(at(0).getTime())).toEqual({ total: 2, up: 1 });
    expect(countChecksBy(rows, policy, hour, now, "us").get(at(0).getTime())).toEqual({ total: 2, up: 1 });
    expect(countChecksBy(rows, policy, hour, now, "eu").get(at(0).getTime())).toEqual({ total: 2, up: 2 });
  });

  it("leaves maintenance out, and the whole cycle when any region of it was in maintenance", () => {
    const rows = [
      row(0, "eu", false, { inMaintenance: true }),
      row(5, "eu", false, { executionGroupId: "c1", inMaintenance: true }),
      row(6, "us", false, { executionGroupId: "c1" }),
      row(10, "eu", true),
    ];
    const all = countChecksBy(rows, noPolicy, hour, at(600).getTime());
    expect(all.get(at(0).getTime())).toEqual({ total: 1, up: 1 });
    // With a location filter the other region's maintenance still mutes the cycle.
    const us = countChecksBy(rows, noPolicy, hour, at(600).getTime(), "us");
    expect(us.size).toBe(0);
  });
});

describe("plan retention", () => {
  // The 7d and 30d charts read hourly aggregates and never show a retention cut for them: every plan must keep
  // them for the longest range. If a plan drops below, the history route has to read the org's window.
  it("keeps hourly aggregates for at least the 30-day chart on every plan", () => {
    const days = [catalog.plus.limits, catalog.pro.limits, catalog.trial.retention].map((p) => p.aggregatedDataRetentionDays);
    expect(Math.min(...days) * 86_400_000).toBeGreaterThanOrEqual(HISTORY_RANGES["30d"]);
  });
});
