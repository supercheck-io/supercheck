import type { CalendarShift } from "@/hooks/use-on-call";
import { isoDate, zonedTimeToUtc } from "@/lib/maintenance/occurrence";

const DAY = 86_400_000;
/** One day of the viewer's calendar. */
export type CalendarDay = { start: Date; end: Date };
export type DayPlan = CalendarDay & {
  /** On call at the handover time of this day: the shift that starts or goes on then. The day takes its colour. */
  main: CalendarShift | undefined;
  /** Cover and gaps that miss every handover time, such as cover for an afternoon. */
  short: CalendarShift[];
  /** Every shift that touches the day, in order. */
  all: CalendarShift[];
};

export const startOfDay = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate());
/** By date, not by 24 hours: a day can last 23 or 25. */
export const addDays = (day: Date, days: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
const monday = (day: Date) => addDays(day, -((day.getDay() + 6) % 7));

/** The days on screen: the whole weeks of the month of `selected`, or the two weeks around it, counted from this week. */
export function visibleDays(selected: Date, today: Date, twoWeeks: boolean): CalendarDay[] {
  let first = monday(new Date(selected.getFullYear(), selected.getMonth(), 1));
  let count = 14;
  if (twoWeeks) {
    const thisWeek = monday(today);
    first = addDays(thisWeek, Math.floor(Math.round((selected.getTime() - thisWeek.getTime()) / DAY) / 14) * 14);
  } else {
    const last = new Date(selected.getFullYear(), selected.getMonth() + 1, 0);
    count = Math.ceil((Math.round((last.getTime() - first.getTime()) / DAY) + 1) / 7) * 7;
  }
  return Array.from({ length: count }, (_, index) => ({ start: addDays(first, index), end: addDays(first, index + 1) }));
}

const starts = (shift: CalendarShift) => Date.parse(shift.startsAt);
const ends = (shift: CalendarShift) => Date.parse(shift.endsAt);

/** The schedule's handover time that falls on this day of the viewer, which can be a date before or up to two after the UTC date of its start in the schedule's zone. */
function handoverOn({ start, end }: CalendarDay, schedule: { handoffTime: string; timezone: string }): number {
  const found = [-1, 0, 1, 2].map((offset) => zonedTimeToUtc(isoDate(start.getTime() + offset * DAY), schedule.handoffTime, schedule.timezone)).find((at) => at >= start && at < end);
  return (found ?? new Date((start.getTime() + end.getTime()) / 2)).getTime();
}

export function planDays(days: CalendarDay[], shifts: CalendarShift[], schedule: { handoffTime: string; timezone: string }): DayPlan[] {
  const main = days.map((day) => {
    const at = handoverOn(day, schedule);
    return shifts.find((shift) => starts(shift) <= at && ends(shift) > at);
  });
  const shown = new Set(main);
  return days.map((day, index) => {
    const all = shifts.filter((shift) => starts(shift) < day.end.getTime() && ends(shift) > day.start.getTime());
    return { ...day, main: main[index], all, short: all.filter((shift) => (shift.coverId || !shift.person) && !shown.has(shift)) };
  });
}

export type Stretch<P> = { person: P | null; startsAt: string; endsAt: string };

/** Shifts between two times with the time nobody has in between, which a list of shifts leaves out. Shifts keep their real start and end. */
export function withGaps<P, S extends { person: P; startsAt: string; endsAt: string }>(shifts: S[], from: number, to: number): (S | Stretch<P>)[] {
  const all: (S | Stretch<P>)[] = [];
  const gap = (start: number, end: number) => { if (end > start) all.push({ person: null, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() }); };
  let at = from;
  for (const shift of shifts) {
    const [start, end] = [Date.parse(shift.startsAt), Date.parse(shift.endsAt)];
    if (end <= at || start >= to) continue;
    gap(at, start);
    all.push(shift);
    at = end;
  }
  gap(at, to);
  return all;
}

export type Bar = { shift: CalendarShift; column: number; days: number; /** The shift begins or ends here, not in another row. */ first: boolean; last: boolean };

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
  if (open && open.column + open.days === week.length) open.last = ends(open.shift) < addDays(week.at(-1)!.end, 1).getTime();
  return bars;
}
