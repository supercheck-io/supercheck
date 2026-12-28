import { barPaths, dayText } from "@/components/day-bars";
import { toBars } from "@/components/history";
import { failedSpans, scaleTop, toPath } from "@/components/response-chart";

const bucket = (t: number, total: number, up: number, avgMs: number | null = 100) => ({ t, total, up, avgMs });

it("lets one failed check colour its bar, keeps gaps, and shows maintenance as planned", () => {
  const history = { from: 0, to: 40, maintenance: [{ start: 30, end: 35 }], buckets: [bucket(0, 5, 5), bucket(5, 5, 4), bucket(20, 2, 2), bucket(32, 3, 0), bucket(40, 1, 1)] };
  expect(toBars(history, 4)).toEqual(["down", "none", "up", "maintenance"]);
});

it("breaks the line where nothing was measured", () => {
  const path = toPath({ from: 0, to: 30, buckets: [bucket(0, 1, 1), bucket(10, 1, 1), bucket(20, 0, 0, null), bucket(30, 1, 1)] }, 200);
  expect(path.match(/M/g)).toHaveLength(2);
  expect(path.match(/L/g)).toHaveLength(1);
  // A point alone is still drawn.
  expect(toPath({ from: 0, to: 30, buckets: [bucket(0, 0, 0, null), bucket(10, 1, 1), bucket(20, 0, 0, null)] }, 200)).toMatch(/^M[\d.]+ [\d.]+h/);
});

it("puts round numbers on the scale, with room for the highest value", () => {
  expect([0, 182, 400, 401, 2600, 14_000].map(scaleTop)).toEqual([1, 200, 400, 1000, 4000, 20_000]);
});

it("joins neighbouring failures into one mark, over buckets without a check", () => {
  const history = { from: 0, to: 100, bucketMs: 10, buckets: [bucket(0, 1, 1), bucket(10, 2, 1), bucket(20, 0, 0, null), bucket(30, 1, 0, null), bucket(40, 1, 1), bucket(90, 1, 0, null)] };
  expect(failedSpans(history)).toEqual([{ start: 0.1, end: 0.4 }, { start: 0.9, end: 1 }]);
});

it("draws a monitor's day with one path per state, and says it in words", () => {
  const paths = barPaths(["up", "up", "down", "none", "from the future" as never]);
  expect(Object.keys(paths).sort()).toEqual(["down", "none", "up"]);
  expect(paths.up!.match(/M/g)).toHaveLength(2);
  const day = { id: "m", uptime: 99.931, checks: 1440, failed: 1, avgResponseMs: 182, bars: [] };
  expect(dayText(day)).toBe("99.93% up in 24 hours, 1 failed check, 182 ms on average");
  expect(dayText({ ...day, failed: 0, avgResponseMs: null, uptime: 100 })).toBe("100% up in 24 hours");
  expect(dayText({ ...day, uptime: null })).toBe("no checks in the last 24 hours");
});
