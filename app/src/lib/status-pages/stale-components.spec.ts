import { staleComponentIds } from "./stale-components";

const now = Date.parse("2026-11-09T12:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000);
const link = (componentId: string, over: Partial<Parameters<typeof staleComponentIds>[0][number]> = {}) => ({
  componentId, enabled: true, status: "up", frequencyMinutes: 1, lastCheckAt: ago(1), createdAt: ago(10_000), updatedAt: ago(10_000), ...over,
});

describe("staleComponentIds", () => {
  it("marks a component stale only when every running monitor is overdue", () => {
    expect(staleComponentIds([
      link("stale", { lastCheckAt: ago(16) }),
      link("stale", { lastCheckAt: ago(30), frequencyMinutes: 5 }),
      link("mixed", { lastCheckAt: ago(60) }),
      link("mixed"),
      link("fresh"),
    ], now)).toEqual(new Set(["stale"]));
  });

  it("waits three intervals, and at least 15 minutes", () => {
    expect(staleComponentIds([link("a", { lastCheckAt: ago(14) })], now).size).toBe(0);
    expect(staleComponentIds([link("b", { frequencyMinutes: 10, lastCheckAt: ago(29) })], now).size).toBe(0);
    expect(staleComponentIds([link("c", { frequencyMinutes: 10, lastCheckAt: ago(31) })], now)).toEqual(new Set(["c"]));
  });

  it("ignores paused and disabled monitors, even next to an overdue one", () => {
    expect(staleComponentIds([
      link("paused", { status: "paused", lastCheckAt: ago(600) }),
      link("disabled", { enabled: false, lastCheckAt: ago(600) }),
      link("mixed", { lastCheckAt: ago(600) }),
      link("mixed", { status: "paused", lastCheckAt: ago(1) }),
    ], now)).toEqual(new Set(["mixed"]));
  });

  it("counts from the resume while the first check after it is awaited, and only then", () => {
    expect(staleComponentIds([
      link("resumed", { status: "pending", lastCheckAt: ago(5000), updatedAt: ago(5) }),
      link("silent", { status: "pending", lastCheckAt: ago(5000), updatedAt: ago(16) }),
      link("slow", { status: "pending", frequencyMinutes: 60, lastCheckAt: ago(5000), updatedAt: ago(170) }),
      // Checks came in after the resume: editing a monitor does not make its old result fresh.
      link("edited", { status: "up", lastCheckAt: ago(600), updatedAt: ago(1) }),
    ], now)).toEqual(new Set(["silent", "edited"]));
  });

  it("ages a never-checked monitor from its creation", () => {
    expect(staleComponentIds([
      link("new", { lastCheckAt: null, createdAt: ago(5) }),
      link("stuck", { lastCheckAt: null, createdAt: ago(600) }),
    ], now)).toEqual(new Set(["stuck"]));
  });
});

describe("heartbeat monitors (B19)", () => {
  it("does not flag a healthy daily heartbeat, and flags one silent for three intervals", () => {
    expect(staleComponentIds([link("daily", { frequencyMinutes: 1440, lastCheckAt: ago(23 * 60) })], now).size).toBe(0);
    expect(staleComponentIds([link("daily", { frequencyMinutes: 1440, lastCheckAt: ago(3 * 1440 + 1) })], now)).toEqual(new Set(["daily"]));
  });
});
