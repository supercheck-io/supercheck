/** @jest-environment node */
// Chart buckets of the monitor detail page: bucket widths and the shared check counter. The query paths run
// against PostgreSQL in monitor-history.db.spec.ts.
jest.mock("@/utils/db", () => ({ db: {} }));
import catalog from "@/lib/billing/plan-catalog.json";
import { countChecksBy, HISTORY_RANGES, localBucketStarts, pickBucketMs, validTimeZone, type CheckRow } from "./monitor-aggregation-service";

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

  it("is strictly wider than the check interval, so jitter never leaves an empty bucket", () => {
    expect(pickBucketMs("24h", 15)).toBe(30 * MIN);
    expect(pickBucketMs("24h", 30)).toBe(60 * MIN);
    expect(pickBucketMs("24h", 60)).toBe(120 * MIN);
    expect(pickBucketMs("7d", 120)).toBe(180 * MIN);
    expect(pickBucketMs("24h", 20)).toBe(30 * MIN);
    expect(pickBucketMs("7d", 240)).toBe(360 * MIN);
    // Past the top rung the widest bar is used.
    expect(pickBucketMs("30d", 5000)).toBe(1440 * MIN);
    expect(pickBucketMs("24h", 1440)).toBe(1440 * MIN);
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
  // The 7d and 30d charts read hourly aggregates. The route marks a cut from the organization's effective plan row
  // (a self-hosted row may be short); on cloud no plan should cut the longest range at all.
  it("keeps hourly aggregates for at least the 30-day chart on every plan", () => {
    const days = [catalog.plus.limits, catalog.pro.limits, catalog.trial.retention].map((p) => p.aggregatedDataRetentionDays);
    expect(Math.min(...days) * 86_400_000).toBeGreaterThanOrEqual(HISTORY_RANGES["30d"]);
  });
});

describe("localBucketStarts", () => {
  const H = 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  it("matches plain UTC flooring in UTC", () => {
    const end = Date.UTC(2026, 10, 20, 13, 7);
    const from = end - 7 * 24 * H;
    const starts = localBucketStarts(from, end, 2 * H, "UTC");
    expect(starts[0]).toBe(Math.floor(from / (2 * H)) * 2 * H);
    expect(starts).toHaveLength(85);
    starts.forEach((t, i) => i > 0 && expect(t - starts[i - 1]).toBe(2 * H));
  });

  it("aligns 2h and 6h buckets to local midnight in a half-hour zone", () => {
    const end = Date.UTC(2026, 10, 20, 13, 7);
    // 00:30Z is 06:00 in Kolkata (+05:30).
    expect(localBucketStarts(end - 24 * H, end, 2 * H, "Asia/Kolkata").every((t) => new Date(t).getUTCMinutes() === 30)).toBe(true);
    const six = localBucketStarts(end - 30 * 24 * H, end, 6 * H, "Asia/Kolkata");
    expect(six.map((t) => (new Date(t).getUTCHours() * 60 + new Date(t).getUTCMinutes() + 330) % 360)).toEqual(six.map(() => 0));
  });

  it("follows the wall clock across a DST change", () => {
    // New York leaves DST on 2026-11-01 at 02:00 local (06:00Z): that day has 25 hours.
    const from = Date.UTC(2026, 9, 31, 4);
    const starts = localBucketStarts(from, Date.UTC(2026, 10, 2, 5), 6 * H, "America/New_York");
    expect(starts.map(iso)).toEqual([
      "2026-10-31T04:00:00.000Z", // 00:00 EDT
      "2026-10-31T10:00:00.000Z",
      "2026-10-31T16:00:00.000Z",
      "2026-10-31T22:00:00.000Z",
      "2026-11-01T04:00:00.000Z", // 00:00 EDT, the 25-hour day
      "2026-11-01T11:00:00.000Z", // 06:00 EST: this bucket is 7 hours
      "2026-11-01T17:00:00.000Z",
      "2026-11-01T23:00:00.000Z", // the next bucket starts at 00:00 EST (05:00Z), the exclusive end
    ]);
  });

  it("gives the hour a fall-back repeats its own 15-minute buckets", () => {
    // 01:00-02:00 local happens twice on 2026-11-01 in New York (05:00Z-07:00Z): eight buckets of 15 minutes, not one of 75.
    const starts = localBucketStarts(Date.UTC(2026, 10, 1, 5), Date.UTC(2026, 10, 1, 7), 15 * 60_000, "America/New_York");
    expect(starts).toHaveLength(8);
    expect(starts.every((t, i) => i === 0 || t - starts[i - 1] === 15 * 60_000)).toBe(true);
  });

  it("skips the wall hour a spring-forward change removes", () => {
    // New York enters DST on 2026-03-08 at 02:00 local: the 02:00 edge maps to 03:00 EDT (07:00Z), same as 03:00.
    const starts = localBucketStarts(Date.UTC(2026, 2, 8, 5), Date.UTC(2026, 2, 8, 10), H, "America/New_York");
    expect(new Set(starts).size).toBe(starts.length);
    expect(starts.map(iso)).toEqual([
      "2026-03-08T05:00:00.000Z",
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T08:00:00.000Z",
      "2026-03-08T09:00:00.000Z",
    ]);
  });
});

it("starts the bucket after a spring-forward gap at the first real instant", () => {
  // 2h buckets on 2026-03-08 in New York: 00:00 EST, then 02:00 does not exist and maps to 03:00 EDT, then 04:00.
  const starts = localBucketStarts(Date.UTC(2026, 2, 8, 5), Date.UTC(2026, 2, 8, 9), 2 * 3_600_000, "America/New_York");
  expect(starts.map((t) => new Date(t).toISOString())).toEqual([
    "2026-03-08T05:00:00.000Z",
    "2026-03-08T07:00:00.000Z",
    "2026-03-08T08:00:00.000Z",
  ]);
});

it("starts the day after a midnight spring-forward at the first real instant", () => {
  // Santiago moves 00:00 to 01:00 on 2026-09-06 (-04 to -03): that day's first 6h bucket starts 01:00 -03 (04:00Z).
  const starts = localBucketStarts(Date.UTC(2026, 8, 5, 22), Date.UTC(2026, 8, 6, 10), 6 * 3_600_000, "America/Santiago");
  expect(starts.map((t) => new Date(t).toISOString())).toEqual([
    "2026-09-05T22:00:00.000Z",
    "2026-09-06T04:00:00.000Z",
    "2026-09-06T09:00:00.000Z",
  ]);
});

describe("validTimeZone", () => {
  it("collapses casing variants to one name", () => {
    expect(validTimeZone("ASIA/KOLKATA")).toBe(validTimeZone("Asia/Kolkata"));
  });

  it.each([
    ["Europe/Berlin", "Europe/Berlin"],
    ["+05:07", "UTC"],
    ["UTC", "UTC"],
    ["Etc/GMT-3", "Etc/GMT-3"],
    ["Etc/GMT+5", "Etc/GMT+5"],
    ["Mars/Olympus", "UTC"],
    ["", "UTC"],
    [null, "UTC"],
    ["x".repeat(65), "UTC"],
  ])("%p -> %p", (zone, expected) => {
    expect(validTimeZone(zone)).toBe(expected);
  });
});
