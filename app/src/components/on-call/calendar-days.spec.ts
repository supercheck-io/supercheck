import type { CalendarShift } from "@/hooks/use-on-call";

import { addDays, planDays, visibleDays, weekBars } from "./calendar-days";

const berlin = { handoffTime: "09:00", timezone: "Europe/Berlin" };
const shift = (name: string | null, startsAt: string, endsAt: string, coverId: string | null = null): CalendarShift => ({ person: name ? { id: name, name } : null, startsAt, endsAt, coverId, coveringFor: [] });
const days = (first: string, count: number) => Array.from({ length: count }, (_, i) => ({ start: new Date(Date.parse(first) + i * 86_400_000), end: new Date(Date.parse(first) + (i + 1) * 86_400_000) }));
const names = (plan: ReturnType<typeof planDays>) => plan.map((day) => day.main?.person?.name ?? "-");

it("gives a day to whoever is on call at the handover, and keeps short cover beside it", () => {
  const shifts = [
    shift("maya", "2026-12-21T08:00:00Z", "2026-12-28T08:00:00Z"), shift("sam", "2026-12-28T08:00:00Z", "2026-12-29T13:00:00Z"),
    shift("priya", "2026-12-29T13:00:00Z", "2026-12-29T17:00:00Z", "c-1"), shift("sam", "2026-12-29T17:00:00Z", "2027-01-04T08:00:00Z"),
  ];
  const plan = planDays(days("2026-12-26T23:00:00Z", 4), shifts, berlin);
  expect(names(plan)).toEqual(["maya", "sam", "sam", "sam"]);
  expect(plan.map((day) => day.short.map((s) => s.person!.name))).toEqual([[], [], ["priya"], []]);
  expect(plan[1]!.all.map((s) => s.person!.name)).toEqual(["maya", "sam"]);
});

it("uses the handover that falls on the viewer's day, whatever the date in the schedule's zone", () => {
  // 09:00 in Auckland on the 29th is 20:00 UTC on the 28th.
  const shifts = [shift("maya", "2026-12-27T20:00:00Z", "2026-12-28T20:00:00Z"), shift("sam", "2026-12-28T20:00:00Z", "2026-12-29T20:00:00Z")];
  expect(names(planDays(days("2026-12-27T00:00:00Z", 2), shifts, { handoffTime: "09:00", timezone: "Pacific/Auckland" }))).toEqual(["maya", "sam"]);
});

it("finds the handover each day for a Berlin viewer and a Kolkata schedule handing over at midnight", () => {
  const kolkata = { handoffTime: "00:00", timezone: "Asia/Kolkata" };
  const dates = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 11, 15 + i)).toISOString().slice(0, 10));
  const shifts = dates.map((date, i) => {
    const end = dates[i + 1] ?? "2027-01-15";
    return shift(`p${i % 2}`, new Date(`${date}T00:00:00+05:30`).toISOString(), new Date(`${end}T00:00:00+05:30`).toISOString());
  });
  const berlinDays = Array.from({ length: 7 }, (_, i) => ({
    start: new Date(`${new Date(Date.UTC(2026, 11, 28 + i)).toISOString().slice(0, 10)}T00:00:00+01:00`),
    end: new Date(`${new Date(Date.UTC(2026, 11, 29 + i)).toISOString().slice(0, 10)}T00:00:00+01:00`),
  }));
  const plan = planDays(berlinDays, shifts, kolkata);
  for (const day of plan) {
    const handover = shifts.find((s) => Date.parse(s.startsAt) >= day.start.getTime() && Date.parse(s.startsAt) < day.end.getTime());
    expect(handover).toBeDefined();
    expect(day.main).toBe(handover);
  }
});

it("keeps one person per day when the clock changes", () => {
  // Berlin goes to summer time on 28 March 2027, so that day has 23 hours.
  const at = ["2027-03-26T23:00:00Z", "2027-03-27T23:00:00Z", "2027-03-28T22:00:00Z", "2027-03-29T22:00:00Z"].map((iso) => new Date(iso));
  const shifts = [shift("maya", "2027-03-27T08:00:00Z", "2027-03-28T07:00:00Z"), shift("sam", "2027-03-28T07:00:00Z", "2027-03-29T07:00:00Z"), shift("priya", "2027-03-29T07:00:00Z", "2027-03-30T07:00:00Z")];
  expect(names(planDays([0, 1, 2].map((i) => ({ start: at[i]!, end: at[i + 1]! })), shifts, berlin))).toEqual(["maya", "sam", "priya"]);
});

it("draws one bar per shift and says where it is cut by the week", () => {
  const shifts = [shift("sam", "2026-12-18T08:00:00Z", "2026-12-23T08:00:00Z"), shift(null, "2026-12-23T08:00:00Z", "2027-01-20T08:00:00Z")];
  expect(weekBars(planDays(days("2026-12-20T23:00:00Z", 7), shifts, berlin)).map(({ shift: s, ...bar }) => [s.person?.name ?? null, bar])).toEqual([
    ["sam", { column: 0, days: 2, first: false, last: true }], [null, { column: 2, days: 5, first: true, last: false }],
  ]);
});

it("shows whole weeks from Monday: the month, or two weeks counted from this one", () => {
  const month = visibleDays(new Date(2026, 11, 25), new Date(2026, 11, 25), false);
  expect([month.length, month[0]!.start, month.at(-1)!.start]).toEqual([35, new Date(2026, 10, 30), new Date(2027, 0, 3)]);
  expect(visibleDays(new Date(2027, 1, 10), new Date(2026, 11, 25), false)).toHaveLength(28);
  const today = new Date(2026, 11, 25);
  expect(visibleDays(today, today, true).map((day) => day.start).at(0)).toEqual(new Date(2026, 11, 21));
  expect(visibleDays(addDays(today, 14), today, true)[0]!.start).toEqual(new Date(2027, 0, 4));
  expect(visibleDays(addDays(today, -7), today, true)[0]!.start).toEqual(new Date(2026, 11, 7));
});
