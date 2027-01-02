"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, UserPlus, X } from "lucide-react";

import { addDays, planDays, startOfDay, visibleDays, weekBars, type DayPlan } from "@/components/on-call/calendar-days";
import { CoverDialog } from "@/components/on-call/cover-dialog";
import { RemoveCover } from "@/components/on-call/remove-cover";
import { dayPart, personName, shiftDay, shiftRange } from "@/components/on-call/format";
import { NOBODY_BAR, personLook } from "@/components/on-call/person-tone";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { initials, UserCell } from "@/components/ui/user-cell";
import { useIsMobile } from "@/hooks/use-mobile";
import { useScheduleCalendar, type CalendarShift, type Schedule } from "@/hooks/use-on-call";
import { cn } from "@/lib/utils";

const KEYS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

const dayName = (day: Date) => day.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "long" });
const shortDate = (day: Date) => day.toLocaleDateString("en-US", { day: "numeric", month: "short" });

function shiftText(shift: CalendarShift, currentUserId: string | undefined) {
  if (!shift.person) return "Nobody";
  const cover = shift.coveringFor.map((person) => (person.id === currentUserId ? "you" : person.name)).join(" and ");
  return `${personName(shift.person, currentUserId)}${cover ? `, covering for ${cover}` : shift.coverId ? ", cover" : ""}`;
}

type DayDetails = { title: string; content: ReactNode };

/**
 * Who is on call on which day: a month, or two weeks on a phone. Pick a day to see its exact times and to add or remove cover.
 * The picked day shows below, or where `side` puts it: a panel beside the calendar, which then fills the height it is given.
 */
export function ScheduleCalendar({ schedule, canCover, currentUserId, side }: { schedule: Schedule; canCover: boolean; currentUserId: string | undefined; side?: (day: DayDetails) => ReactNode }) {
  const narrow = useIsMobile();
  const [opened] = useState(() => new Date());
  const [picked, setPicked] = useState<Date | null>(null);
  const [covering, setCovering] = useState<CalendarShift | null>(null);
  const [removing, setRemoving] = useState<CalendarShift | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const focusPicked = useRef(false);

  const [now, setNow] = useState(opened);
  const today = startOfDay(now);
  const selected = picked ?? today;
  const days = visibleDays(selected, today, narrow);
  const query = useScheduleCalendar(schedule.id, days[0]!.start, days.at(-1)!.end);
  const plan = planDays(days, query.data?.shifts ?? [], schedule);
  const weeks = Array.from({ length: plan.length / 7 }, (_, index) => plan.slice(index * 7, index * 7 + 7));
  const current = plan.find((day) => day.start.getTime() === selected.getTime())!;

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!focusPicked.current) return;
    focusPicked.current = false;
    grid.current?.querySelector<HTMLElement>(`[data-day="${selected.getTime()}"]`)?.focus();
  }, [selected]);

  const lookOf = useMemo(() => personLook(schedule), [schedule]);
  const over = (shift: CalendarShift) => Date.parse(shift.endsAt) <= now.getTime();
  const look = (shift: CalendarShift) => {
    if (!shift.person) return NOBODY_BAR;
    const person = lookOf(shift.person.id);
    return cn("border-l-4", over(shift) ? cn(person.past, "text-muted-foreground") : cn(person.bar, "font-medium"));
  };

  const page = (direction: 1 | -1) => {
    const next = narrow ? addDays(days[0]!.start, direction * 14) : new Date(selected.getFullYear(), selected.getMonth() + direction, 1);
    const shown = visibleDays(next, today, narrow);
    // Back on the current page, today is the useful day.
    const hasToday = narrow ? shown.some((day) => day.start.getTime() === today.getTime()) : next.getMonth() === today.getMonth() && next.getFullYear() === today.getFullYear();
    setPicked(hasToday ? today : next);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = KEYS[event.key];
    if (!step) return;
    event.preventDefault();
    focusPicked.current = true;
    setPicked(addDays(selected, step));
  };
  const label = (day: DayPlan) => [dayName(day.start), day.start.getTime() === today.getTime() && "today", ...[...(day.main ? [day.main] : []), ...day.short].map((shift) => shiftText(shift, currentUserId))].filter(Boolean).join(", ");

  const title = narrow ? `${shortDate(days[0]!.start)} to ${shortDate(days.at(-1)!.start)}` : selected.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const span = narrow ? "two weeks" : "month";

  const day: DayDetails = {
    title: dayName(selected),
    content: (
      <div aria-live="polite">
        {query.isError ? (
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">The calendar could not be loaded.<Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button></div>
        ) : !query.data ? <Skeleton className="mt-2 h-9 w-full" /> : (
          <ul className="divide-y">
            {current.all.map((shift) => {
              const part = dayPart(shift, current);
              const covered = shift.person && shift.coverId && shiftText(shift, currentUserId).slice(personName(shift.person, currentUserId)!.length + 2);
              return (
                <li key={shift.startsAt} className="flex items-center gap-3 py-1.5 text-sm">
                  <span className="min-w-0 flex-1">
                    {shift.person ? <UserCell name={personName(shift.person, currentUserId)} userId={shift.person.id} image={shift.person.image} className="font-medium" /> : <span className="font-medium text-destructive">Nobody</span>}
                    {covered && <span className="block truncate text-muted-foreground" title={covered}>{covered[0]!.toUpperCase() + covered.slice(1)}</span>}
                    <span className="block tabular-nums" title={shiftRange(shift)}>{part}{part.startsWith("From") && <span className="text-muted-foreground"> to {shiftDay(shift.endsAt)}</span>}</span>
                    {part === "All day" && <span className="block text-xs tabular-nums text-muted-foreground" title={shiftRange(shift)}>{shiftDay(shift.startsAt)} to {shiftDay(shift.endsAt)}</span>}
                  </span>
                  {canCover && !over(shift) && (shift.coverId
                    ? <Button type="button" variant="outline" size="sm" onClick={() => setRemoving(shift)}><X className="h-4 w-4" />Remove cover</Button>
                    : <Button type="button" variant="outline" size="sm" onClick={() => setCovering(shift)}><UserPlus className="h-4 w-4" />Add cover</Button>)}
                </li>
              );
            })}
          </ul>
        )}
        {current.end <= now && <p className="mt-1 text-xs text-muted-foreground">Past days follow the current rotation. The page log shows who was really paged.</p>}
      </div>
    ),
  };

  const heading = (
    <div className="flex flex-wrap items-center gap-2">
      <h2 id="oc-calendar" className="mr-auto text-sm font-semibold" aria-live="polite">{title}</h2>
      <Button type="button" variant="outline" size="sm" onClick={() => setPicked(null)}>Today</Button>
      <Button type="button" variant="outline" size="icon" className="h-8 w-8" aria-label={`Previous ${span}`} onClick={() => page(-1)}><ChevronLeft className="h-4 w-4" /></Button>
      <Button type="button" variant="outline" size="icon" className="h-8 w-8" aria-label={`Next ${span}`} onClick={() => page(1)}><ChevronRight className="h-4 w-4" /></Button>
    </div>
  );
  const calendar = (
    <div ref={grid} role="grid" aria-labelledby="oc-calendar" aria-busy={query.isPending} onKeyDown={onKeyDown} className={cn(side && "flex flex-1 flex-col")}>
      <div role="row" className="grid grid-cols-7 border-b bg-muted/40 text-center text-xs text-muted-foreground">
        {days.slice(0, 7).map(({ start }) => <div key={start.getTime()} role="columnheader" aria-label={start.toLocaleDateString("en-US", { weekday: "long" })} className="py-1.5">{start.toLocaleDateString("en-US", { weekday: "short" })}</div>)}
      </div>
      {weeks.map((week) => (
        <div key={week[0]!.start.getTime()} role="row" className={cn("relative grid grid-cols-7 border-b last:border-b-0", side && "xl:flex-1")}>
          {week.map((day) => {
            const isToday = day.start.getTime() === today.getTime();
            const isSelected = day.start.getTime() === selected.getTime();
            const outside = !narrow && day.start.getMonth() !== selected.getMonth();
            return (
              <div key={day.start.getTime()} role="gridcell" aria-selected={isSelected} className="border-r last:border-r-0">
                <button
                  type="button"
                  data-day={day.start.getTime()}
                  tabIndex={isSelected ? 0 : -1}
                  aria-label={query.data ? label(day) : dayName(day.start)}
                  aria-current={isToday ? "date" : undefined}
                  onClick={() => setPicked(day.start)}
                  className={cn("flex w-full items-start p-1 text-xs tabular-nums hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", side ? "h-full min-h-20 xl:min-h-[4.5rem]" : "h-20", isSelected && "bg-muted", (outside || day.end <= now) && "text-muted-foreground")}
                >
                  <span className={cn("grid h-6 min-w-6 place-items-center rounded-full px-1", isToday && "border border-foreground font-semibold")}>{day.start.getDate()}</span>
                </button>
              </div>
            );
          })}
          {/* The day buttons already say all of this to a screen reader. */}
          <div aria-hidden className="pointer-events-none absolute inset-x-0 top-7 grid grid-cols-7 gap-y-1 text-xs">
            {query.isPending && <Skeleton className="col-span-7 mx-1 h-5" />}
            {weekBars(week).map(({ shift, column, days: length, first, last }) => (
              <div key={shift.startsAt} style={{ gridColumn: `${column + 1} / span ${length}`, gridRow: 1 }} className={cn("overflow-hidden bg-card", first && "ml-1 rounded-l-sm", last && "mr-1 rounded-r-sm")}>
                <div className={cn("h-5 truncate leading-[1.125rem]", narrow ? "px-0.5" : "px-1.5", look(shift), first && "rounded-l-sm", last && "rounded-r-sm")}>{narrow && length === 1 && shift.person ? initials(shift.person.name) : shiftText(shift, currentUserId)}</div>
              </div>
            ))}
            {week.map((day, column) => day.short.length > 0 && (
              <div key={column} style={{ gridColumn: column + 1, gridRow: 2 }} className={cn("mx-1 h-4 truncate rounded-sm text-[11px] leading-[0.875rem]", narrow ? "px-0.5" : "px-1", look(day.short[0]!))}>
                {day.short[0]!.person ? (narrow ? initials(day.short[0]!.person.name) : personName(day.short[0]!.person, currentUserId)) : "Nobody"}{day.short.length > 1 && ` +${day.short.length - 1}`}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
  const zones = <p className="text-xs text-muted-foreground">Times are in your time zone, {zone}.{zone !== schedule.timezone && ` The schedule uses ${schedule.timezone}.`}</p>;
  const dialogs = (
    <>
      {/* The whole cover: newer cover can split it into several shifts in the calendar. */}
      {removing?.person && removing.coverId && <RemoveCover scheduleId={schedule.id} cover={schedule.covers.find((cover) => cover.id === removing.coverId) ?? { ...removing, id: removing.coverId, person: removing.person }} currentUserId={currentUserId} onClose={() => setRemoving(null)} />}
      {covering && <CoverDialog schedule={schedule} shift={covering} onClose={() => setCovering(null)} />}
    </>
  );

  if (side) {
    return (
      <div className="flex flex-1 flex-col divide-y rounded-lg border xl:grid xl:grid-cols-[minmax(0,1fr)_20rem] xl:divide-x xl:divide-y-0">
        <section aria-labelledby="oc-calendar" className="flex min-w-0 flex-col">
          <div className="border-b px-4 py-2.5">{heading}</div>
          {calendar}
          <div className="border-t px-4 py-2">{zones}</div>
        </section>
        <div className="contents min-w-0 flex-col divide-y xl:flex">{side(day)}</div>
        {dialogs}
      </div>
    );
  }
  return (
    <section aria-labelledby="oc-calendar" className="space-y-2">
      {heading}
      <div className="overflow-hidden rounded-lg border">
        {calendar}
        <div className="border-t p-4"><h3 className="text-sm font-medium">{day.title}</h3>{day.content}</div>
      </div>
      {zones}
      {dialogs}
    </section>
  );
}
