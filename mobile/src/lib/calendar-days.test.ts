import { addDays, planDays, twoWeeks, weekBars } from "@/lib/calendar-days";
import type { CalendarShift } from "@/lib/types";

// The same cases as the web calendar (app/src/components/on-call/calendar-days.spec.ts), so that both show the same days.
const shift = (name: string | null, startsAt: string, endsAt: string, coverId: string | null = null): CalendarShift => ({ person: name ? { id: name, name } : null, startsAt, endsAt, coverId, coveringFor: [] });
const days = (first: string, count: number) => Array.from({ length: count }, (_, i) => ({ start: new Date(Date.parse(first) + i * 86_400_000), end: new Date(Date.parse(first) + (i + 1) * 86_400_000) }));
const nine = (first: string, count: number) => Array.from({ length: count }, (_, i) => new Date(Date.parse(first) + i * 86_400_000).toISOString());
const names = (plan: ReturnType<typeof planDays>) => plan.map((day) => day.main?.person?.name ?? "-");

it("gives a day to whoever is on call at the handover, and keeps short cover beside it", () => {
  const shifts = [
    shift("maya", "2026-12-21T08:00:00Z", "2026-12-28T08:00:00Z"), shift("sam", "2026-12-28T08:00:00Z", "2026-12-29T13:00:00Z"),
    shift("priya", "2026-12-29T13:00:00Z", "2026-12-29T17:00:00Z", "c-1"), shift("sam", "2026-12-29T17:00:00Z", "2027-01-04T08:00:00Z"),
  ];
  const plan = planDays(days("2026-12-26T23:00:00Z", 4), { shifts, handovers: nine("2026-12-27T08:00:00Z", 4) });
  expect(names(plan)).toEqual(["maya", "sam", "sam", "sam"]);
  expect(plan.map((day) => day.short.map((s) => s.person!.name))).toEqual([[], [], ["priya"], []]);
  expect(plan[1]!.all.map((s) => s.person!.name)).toEqual(["maya", "sam"]);
});

it("uses midday when the clock change leaves a day without a handover", () => {
  const shifts = [shift("maya", "2027-03-27T00:00:00Z", "2027-03-28T00:00:00Z"), shift(null, "2027-03-28T00:00:00Z", "2027-03-29T00:00:00Z")];
  expect(names(planDays(days("2027-03-27T00:00:00Z", 2), { shifts, handovers: [] }))).toEqual(["maya", "-"]);
});

it("draws one bar per shift and says where it is cut by the week", () => {
  const shifts = [shift("sam", "2026-12-18T08:00:00Z", "2026-12-23T08:00:00Z"), shift(null, "2026-12-23T08:00:00Z", "2027-01-20T08:00:00Z")];
  expect(weekBars(planDays(days("2026-12-20T23:00:00Z", 7), { shifts, handovers: nine("2026-12-21T08:00:00Z", 7) })).map(({ shift: s, ...bar }) => [s.person?.name ?? null, bar])).toEqual([
    ["sam", { column: 0, days: 2, first: false, last: true }], [null, { column: 2, days: 5, first: true, last: false }],
  ]);
});

it("shows two whole weeks from Monday, counted from this one", () => {
  const today = new Date(2026, 11, 25);
  expect(twoWeeks(today, 0)).toHaveLength(14);
  expect([-1, 0, 1].map((page) => twoWeeks(today, page)[0]!.start)).toEqual([new Date(2026, 11, 7), new Date(2026, 11, 21), new Date(2027, 0, 4)]);
  expect(twoWeeks(addDays(today, 2), 0)[0]!.start).toEqual(new Date(2026, 11, 21));
});
