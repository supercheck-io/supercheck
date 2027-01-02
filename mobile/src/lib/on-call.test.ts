import { coverSpans, pagingText, shiftText, stepRows, turnEnd, turns } from "@/lib/on-call";
import type { OnCall, OnCallSchedule, Paging } from "@/lib/types";

const now = new Date(2026, 11, 25, 12);
const at = (days: number, hour = 9) => new Date(2026, 11, 25 + days, hour).toISOString();
const sam = { id: "sam", name: "Sam" };
const schedule = (name: string, mine: OnCallSchedule["mine"]): OnCallSchedule => ({ id: name, name, timezone: "UTC", onCallNow: null, next: null, project: { id: "p", name: "Shop" }, canCover: true, mine });

it("puts the shift that ends first on top and keeps later ones apart", () => {
  const data: OnCall = {
    waiting: [],
    schedules: [
      schedule("Alone", [{ startsAt: at(-9), endsAt: null, then: null }]),
      schedule("Payments", [{ startsAt: at(-2), endsAt: at(3), then: sam }, { startsAt: at(10), endsAt: at(17), then: sam }]),
      schedule("Search", [{ startsAt: at(-9), endsAt: at(-2), then: sam }, { startsAt: at(5), endsAt: at(6), then: null }]),
    ],
  };
  const { current, upcoming } = turns(data, now.getTime());
  expect(current.map((turn) => turn.schedule.name)).toEqual(["Payments", "Alone"]);
  expect(upcoming.map((turn) => turn.schedule.name)).toEqual(["Search", "Payments"]);
});

it("offers the rest of a running shift, or a few hours that fit in it", () => {
  const spans = coverSpans({ startsAt: at(-2), endsAt: at(0, 18) }, now);
  expect(spans.map((span) => span.label)).toEqual([expect.stringMatching(/^Until /), "For 1 hour", "For 4 hours"]);
  expect(spans.every((span) => span.startsAt === now)).toBe(true);
});

it("offers only the picked day of a longer shift, cut to the shift", () => {
  const day = { start: new Date(2026, 11, 29), end: new Date(2026, 11, 30) };
  const [only, whole] = coverSpans({ startsAt: at(3), endsAt: at(10) }, now, day);
  expect([only!.startsAt, only!.endsAt]).toEqual([day.start, day.end]);
  expect([whole!.startsAt.toISOString(), whole!.endsAt.toISOString()]).toEqual([at(3), at(10)]);
  const first = { start: new Date(2026, 11, 28), end: new Date(2026, 11, 29) };
  expect(coverSpans({ startsAt: at(3), endsAt: at(10) }, now, first)[0]!.startsAt.toISOString()).toBe(at(3));
  // A shift that fits in the day has nothing to choose.
  expect(coverSpans({ startsAt: at(4, 13), endsAt: at(4, 17) }, now, day)).toHaveLength(1);
});

it("says who is alerted, who is next and when", () => {
  const paging: Paging = { status: "paging", position: 1, pagedNow: { person: { id: "me", name: "Alex" }, channel: null }, next: { at: new Date(now.getTime() + 180_000).toISOString(), type: "schedule", name: "Sam" } };
  expect(pagingText(paging, "me", now.getTime())).toBe("Alerting you. Sam is next in 3 min.");
  expect(pagingText({ ...paging, next: { ...paging.next!, type: "admins", name: null } }, "other", now.getTime())).toBe("Alerting Alex. The project admins are next in 3 min.");
  expect(pagingText({ ...paging, position: 0, pagedNow: { ...paging.pagedNow!, quiet: true } }, "me", now.getTime())).toBe("You were told without an alarm. Sam is next in 3 min.");
  expect(pagingText({ ...paging, position: 0, pagedNow: { ...paging.pagedNow!, quiet: true } }, "other", now.getTime())).toBe("Alex was told without an alarm. Sam is next in 3 min.");
  expect(pagingText({ ...paging, status: "exhausted" }, "me", now.getTime())).toContain("nobody acknowledged");
  expect(pagingText({ ...paging, status: "acknowledged" }, "me", now.getTime())).toBe("");
});

it("says that the steps repeat while one person is all there is to page", () => {
  const policy = { id: "e", name: "Production", repeatCount: 0, wholeProject: true, services: [], steps: [{ targetType: "schedule" as const, targetId: "s", waitMinutes: 5, targetName: "Payments" }] };
  const titles = (onePersonRounds?: number) => stepRows({ ...policy, onePersonRounds }, () => undefined, "me").map((row) => row.title);
  expect(titles()).toEqual(["Payments", "Project admins"]);
  expect(titles(10)).toEqual(["Payments", "Repeat, up to 10 rounds in all", "Project admins"]);
});

it("names the person covered for, and time without anyone", () => {
  const shift = { person: { id: "me", name: "Alex" }, startsAt: at(0), endsAt: at(1), coverId: "c", coveringFor: [sam] };
  expect(shiftText(shift, "me")).toBe("You, covering for Sam");
  expect(shiftText({ ...shift, coveringFor: [] }, undefined)).toBe("Alex, cover");
  expect(shiftText({ ...shift, person: null }, "me")).toBe("Nobody");
});

it("finds the end of shifts of one person that follow each other", () => {
  const shift = (id: string, from: number, to: number) => ({ person: { id, name: id }, startsAt: at(from), endsAt: at(to), cover: false });
  const [today, tomorrow, later] = [shift("sam", 0, 1), shift("sam", 1, 2), shift("alex", 2, 3)] as const;
  expect(turnEnd(today, [today, tomorrow, later])).toBe(at(2));
  expect(turnEnd(today, [today, later])).toBe(at(1));
  // Past what the server sent, or not known to it.
  expect(turnEnd(today, [today, tomorrow])).toBeNull();
  expect(turnEnd(today, [shift("sam", 0, 5), later])).toBe(at(1));
  expect(turnEnd(today)).toBe(at(1));
});
