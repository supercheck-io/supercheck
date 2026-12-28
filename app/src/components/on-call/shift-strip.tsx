import { withGaps } from "@/components/on-call/calendar-days";
import { personName, shiftDay } from "@/components/on-call/format";
import { NOBODY_BAR, personLook } from "@/components/on-call/person-tone";
import type { Person, Schedule, Shift } from "@/hooks/use-on-call";
import { cn } from "@/lib/utils";

const SPAN = 14 * 86_400_000;

/** Who is on call over the next 14 days, from now, in each person's colour. Names show where they fit; hovering and screen readers get them all. */
export function ShiftStrip({ schedule, now, currentUserId }: { schedule: Schedule; now: number; currentUserId: string | undefined }) {
  if (!schedule.shifts) return null;
  const look = personLook(schedule);
  const parts = withGaps<Person, Shift>(schedule.shifts, now, now + SPAN).map((shift) => {
    const start = Math.max(Date.parse(shift.startsAt), now);
    return { shift, name: shift.person ? personName(shift.person, currentUserId)! : "Nobody", share: (Math.min(Date.parse(shift.endsAt), now + SPAN) - start) / SPAN, day: shiftDay(new Date(start).toISOString()) };
  });
  const text = `Next 14 days: ${parts.map((part, index) => (index ? `${part.name} from ${part.day}` : part.name)).join(", ")}`;
  return (
    <div role="img" aria-label={text} title={text} className="flex h-5 w-full gap-px overflow-hidden text-[11px]">
      {parts.map(({ shift, name, share }) => (
        <span key={shift.startsAt} style={{ width: `${share * 100}%` }} className={cn("min-w-0 overflow-hidden whitespace-nowrap rounded-sm leading-[1.125rem]", shift.person ? cn("border-l-[3px]", look(shift.person.id).bar) : NOBODY_BAR)}>
          {/* Under four days there is no room for a name: its first letter, so the colour is not alone. */}
          {share > 0.28 ? <span className="block truncate px-1 font-medium">{name}</span> : shift.person && <span className="block text-center font-medium">{shift.person.name.charAt(0).toUpperCase()}</span>}
        </span>
      ))}
    </div>
  );
}
