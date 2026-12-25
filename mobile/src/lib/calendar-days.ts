/** The two weeks of a schedule's calendar. The same rules as on the web (app/src/components/on-call/calendar-days.ts). */
import type { Calendar, CalendarShift } from "@/lib/types";

const DAY = 86_400_000;
export type CalendarDay = { start: Date; end: Date };
export type DayPlan = CalendarDay & {
  /** On call at the handover time of this day. The day takes this person's colour. */
  main: CalendarShift | undefined;
  /** Cover and gaps that miss every handover time, such as cover for an afternoon. */
  short: CalendarShift[];
  /** Every shift that touches the day, in order. */
  all: CalendarShift[];
};
export type Bar = { shift: CalendarShift; column: number; days: number; /** The shift begins or ends here, not in another row. */ first: boolean; last: boolean };

export const startOfDay = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate());
/** By date, not by 24 hours: a day can last 23 or 25. */
export const addDays = (day: Date, days: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);

/** Two whole weeks from Monday. Page 0 starts with this week. */
export function twoWeeks(today: Date, page: number): CalendarDay[] {
  const first = addDays(today, page * 14 - ((today.getDay() + 6) % 7));
  return Array.from({ length: 14 }, (_, index) => ({ start: addDays(first, index), end: addDays(first, index + 1) }));
}

const starts = (shift: CalendarShift) => Date.parse(shift.startsAt);
const ends = (shift: CalendarShift) => Date.parse(shift.endsAt);

export function planDays(days: CalendarDay[], { shifts, handovers }: Calendar): DayPlan[] {
  const main = days.map(({ start, end }) => {
    // A clock change can leave a day without a handover: then midday decides.
    const at = handovers.map((time) => Date.parse(time)).find((time) => time >= start.getTime() && time < end.getTime()) ?? (start.getTime() + end.getTime()) / 2;
    return shifts.find((shift) => starts(shift) <= at && ends(shift) > at);
  });
  const shown = new Set(main);
  return days.map((day, index) => {
    const all = shifts.filter((shift) => starts(shift) < day.end.getTime() && ends(shift) > day.start.getTime());
    return { ...day, main: main[index], all, short: all.filter((shift) => (shift.coverId || !shift.person) && !shown.has(shift)) };
  });
}

/** One bar per shift in a week. */
export function weekBars(week: DayPlan[]): Bar[] {
  const bars: Bar[] = [];
  week.forEach(({ main }, column) => {
    if (!main) return;
    const open = bars.at(-1);
    if (open && open.shift === main) open.days += 1;
    else bars.push({ shift: main, column, days: 1, first: column > 0 || starts(main) >= week[0]!.start.getTime(), last: true });
  });
  const open = bars.at(-1);
  // A shift that ends on the morning after the row still has its last bar here.
  if (open && open.column + open.days === week.length) open.last = ends(open.shift) < Math.round(week.at(-1)!.end.getTime() + DAY);
  return bars;
}
