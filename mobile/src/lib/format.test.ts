import { duration, milliseconds, minuteOfDay, moment, percent, plural, shiftRange } from "@/lib/format";
import { monitorState } from "@/lib/labels";
import { pickProject } from "@/lib/queries";
import type { Project } from "@/lib/types";

it("writes lengths the way people say them", () => {
  expect([0, 59_000, 60_000, 3_600_000, 5_400_000, 200_000_000].map(duration)).toEqual(["0 sec", "59 sec", "1 min", "1 h", "1 h 30 min", "2 days"]);
  expect([minuteOfDay(1320).replace(/\s/, " "), minuteOfDay(0).replace(/\s/, " "), milliseconds(212.4), milliseconds(12_345), plural(1, "test"), plural(2, "test")]).toEqual(["10:00 PM", "12:00 AM", "212 ms", "12.3 s", "1 test", "2 tests"]);
});

it("never rounds an outage up to 100%", () => {
  expect(percent(99.999)).toBe("99.99%");
  expect(percent(100)).toBe("100%");
});

it("names the day once it is not today", () => {
  const now = new Date(2026, 11, 23, 9, 0);
  expect(moment(new Date(2026, 11, 23, 8, 5), now)).not.toContain(",");
  expect(moment(new Date(2026, 11, 22, 23, 59), now)).toMatch(/^Yesterday, /);
  expect(moment(null, now)).toBe("");
});

it("counts a monitor once: paused before maintenance before down", () => {
  expect(monitorState({ status: "down", enabled: false, inMaintenance: true })).toBe("paused");
  expect(monitorState({ status: "down", inMaintenance: true })).toBe("planned");
  expect(monitorState({ status: "error" })).toBe("down");
  expect(monitorState({ status: "pending" })).toBe("pending");
});

it("falls back to the default project when the chosen one is gone", () => {
  const projects = [{ id: "a" }, { id: "b", isDefault: true }] as Project[];
  expect(pickProject(projects, "a")?.id).toBe("a");
  expect(pickProject(projects, "gone")?.id).toBe("b");
  expect(pickProject([], "a")).toBeUndefined();
});

it("names the day of a shift once when it ends on the same day", () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 28).toISOString();
  const [start, end] = shiftRange({ startsAt: at(28, 11), endsAt: at(28, 12) }).split(" to ");
  expect(start).toMatch(/28/);
  expect(end).not.toMatch(/Dec|Mon/);
  expect(shiftRange({ startsAt: at(28, 11), endsAt: at(29, 11) }).split(new Date(2026, 11, 28).toLocaleDateString("en-US", { month: "short" }))).toHaveLength(3);
});
