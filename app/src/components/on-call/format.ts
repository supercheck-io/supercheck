import type { Policy, Schedule } from "@/hooks/use-on-call";
import { formatDuration } from "@/components/maintenance/format";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const weekdayOptions = [1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: WEEKDAYS[day]! }));

const TIME = { weekday: "short", hour: "numeric", minute: "2-digit" } as const;
const DATE_TIME = { ...TIME, day: "numeric", month: "short" } as const;

/** "Mon 9:00 AM" within the next six days, else with the date: a bare weekday further away would be ambiguous. In the viewer's time zone. */
export function shiftTime(value: string, now = Date.now()): string {
  const at = new Date(value);
  return at.toLocaleString("en-US", Math.abs(at.getTime() - now) < 6 * 86_400_000 ? TIME : DATE_TIME);
}

const DAY = { weekday: "short", day: "numeric", month: "short" } as const;
/** "Mon, Jan 4". */
export const shiftDay = (value: string) => new Date(value).toLocaleDateString("en-US", DAY);
const clock = (value: string) => new Date(value).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** Always with a date, since a weekly shift starts and ends on the same weekday; only once when it ends on the day it starts. */
export const shiftRange = ({ startsAt, endsAt }: { startsAt: string; endsAt: string }) =>
  `${new Date(startsAt).toLocaleString("en-US", DATE_TIME)} to ${new Date(startsAt).toDateString() === new Date(endsAt).toDateString() ? clock(endsAt) : new Date(endsAt).toLocaleString("en-US", DATE_TIME)}`;

/** Only what falls on this day: "All day", "Until 9:00 AM", "From 9:00 AM" or both times. */
export function dayPart({ startsAt, endsAt }: { startsAt: string; endsAt: string }, day: { start: Date; end: Date }): string {
  const starts = Date.parse(startsAt) > day.start.getTime();
  const ends = Date.parse(endsAt) < day.end.getTime();
  return starts && ends ? `${clock(startsAt)} to ${clock(endsAt)}` : starts ? `From ${clock(startsAt)}` : ends ? `Until ${clock(endsAt)}` : "All day";
}

/** When a shift begins: only the day where it changes at the usual time, which the page says once, in the schedule's zone. With the time where the viewer's clock differs. */
export function shiftStart(startsAt: string, schedule: Pick<Schedule, "handoffTime" | "timezone">): string {
  const usual = [schedule.timezone, undefined].every((timeZone) => new Date(startsAt).toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }) === schedule.handoffTime);
  return usual ? shiftDay(startsAt) : `${shiftDay(startsAt)}, ${clock(startsAt)}`;
}

/** "6 days left", "5 h left", "20 min left": one unit, rounded down, so it never promises more. */
export function timeLeft(endsAt: string, now: number): string {
  const minutes = Math.max(1, Math.floor((Date.parse(endsAt) - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  if (days > 1) return `${days} days left`;
  return `${minutes >= 60 ? `${Math.floor(minutes / 60)} h` : `${minutes} min`} left`;
}

/** "1:28 PM" today, "Yesterday, 1:28 PM", "Dec 21, 1:28 PM", and the year once it is another one. */
export function logTime(value: string, now = new Date()): string {
  const at = new Date(value);
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()) / 86_400_000);
  if (days === 0) return clock(value);
  const date = days === 1 ? "Yesterday" : at.toLocaleDateString("en-US", { day: "numeric", month: "short", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${date}, ${clock(value)}`;
}

/** "Changes weekly, Monday 9:00 AM (Europe/Berlin)". */
export const rotationText = (schedule: Pick<Schedule, "rotation" | "handoffTime" | "handoffWeekday" | "timezone">) =>
  `Changes ${schedule.rotation}, ${schedule.handoffWeekday === null ? "" : `${WEEKDAYS[schedule.handoffWeekday]} `}${clock(`1970-01-01T${schedule.handoffTime}`)} (${schedule.timezone})`;

export const personName = (person: { id: string; name: string } | null | undefined, currentUserId: string | undefined) =>
  person ? (person.id === currentUserId ? "You" : person.name) : null;

export const nextPersonText = (scheduleName: string) => `next person in ${scheduleName}`;

export const usedForText = (policy: Policy) =>
  [...(policy.wholeProject ? ["Whole project"] : []), ...policy.services.map((service) => service.name)].join(", ");

/** "now", "in 4 min": time until a step, never 0. Rounded to the nearest: the clock on screen can be some seconds old. */
export function inMinutes(at: string, now: number): string {
  const ms = Date.parse(at) - now;
  return ms <= 0 ? "now" : `in ${formatDuration(Math.max(1, Math.round(ms / 60_000)))}`;
}

/** Who a test page went to. */
export const testPageText = ({ people }: { people: Array<{ name: string }> }) => `Test page on its way to ${people.map((person) => person.name).join(", ")}`;

/** Why someone without the phone app hears a page by email only, and what helps. */
export const emailOnlyText = (selfHosted: boolean) =>
  `The Supercheck phone app${selfHosted ? " does not work with a self-hosted server" : ", which rings for a page, is not in the app stores yet"}. Set the phone to play a loud sound for emails from Supercheck.`;

/** The projects that use a schedule, or "" when none does. */
export const usedByText = (schedule: Schedule) =>
  [...schedule.usedBy.map((project) => project.name), ...(schedule.usedByOthers ? [schedule.usedBy.length ? "other projects" : "Other projects"] : [])].join(", ");
