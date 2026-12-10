/** @jest-environment node */
import { schedulerCoversTick } from "./scheduler-entries";

const MIN = 60_000;
const at = Date.UTC(2026, 0, 1, 12, 0);
const tick = (fireAt: number) => ({ timestamp: fireAt, opts: { delay: 0 } });

describe("schedulerCoversTick", () => {
  it("covers a tick at or after the scheduler's pending fire", () => {
    expect(schedulerCoversTick({ next: at, iterationCount: 1 }, tick(at))).toBe(true);
  });

  it("does not cover a tick before an unfired scheduler, or with no pending fire", () => {
    expect(schedulerCoversTick({ next: at, iterationCount: 1, every: MIN }, tick(at - MIN))).toBe(false);
    expect(schedulerCoversTick({ next: null, iterationCount: 5, every: MIN }, tick(at))).toBe(false);
  });

  it("derives the first fire of an every-scheduler, with every given as a string", () => {
    expect(schedulerCoversTick({ next: at, iterationCount: 3, every: String(MIN) }, tick(at - 2 * MIN))).toBe(true);
    expect(schedulerCoversTick({ next: at, iterationCount: 3, every: String(MIN) }, tick(at - 3 * MIN))).toBe(false);
  });

  it("walks a cron pattern back in its timezone", () => {
    // Hourly at :00 in Kolkata (UTC+5:30) fires at :30 UTC.
    const next = Date.UTC(2026, 0, 1, 12, 30);
    const s = { next, iterationCount: 3, pattern: "0 * * * *", tz: "Asia/Kolkata" };
    expect(schedulerCoversTick(s, tick(next - 2 * 60 * MIN))).toBe(true);
    expect(schedulerCoversTick(s, tick(next - 2 * 60 * MIN - 1))).toBe(false);
  });

  it("lets the tick run when the pattern cannot be parsed", () => {
    expect(schedulerCoversTick({ next: at, iterationCount: 3, pattern: "not a cron" }, tick(at - MIN))).toBe(false);
  });
});
