import type { Policy, Schedule } from "@/hooks/use-on-call";
import { formatDuration } from "@/components/maintenance/format";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const weekdayOptions = [1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: WEEKDAYS[day]! }));

const TIME = { weekday: "short", hour: "numeric", minute: "2-digit" } as const;
const DATE_TIME = { ...TIME, day: "numeric", month: "short" } as const;

/** "Mon 9:00 AM" within the next six days, else with the date: a bare weekday further away would be ambiguous. In the viewer's time zone. */
export function shiftTime(value: string, now = Date.now()): string {
  const at = new Date(value);
  return at.toLocaleString(undefined, Math.abs(at.getTime() - now) < 6 * 86_400_000 ? TIME : DATE_TIME);
}

/** Always with dates: a weekly shift starts and ends on the same weekday. */
export const shiftRange = ({ startsAt, endsAt }: { startsAt: string; endsAt: string }) =>
  `${new Date(startsAt).toLocaleString(undefined, DATE_TIME)} to ${new Date(endsAt).toLocaleString(undefined, DATE_TIME)}`;

/** "Changes weekly, Monday 09:00 (Europe/Berlin)". */
export const rotationText = (schedule: Pick<Schedule, "rotation" | "handoffTime" | "handoffWeekday" | "timezone">) =>
  `Changes ${schedule.rotation}, ${schedule.handoffWeekday === null ? "" : `${WEEKDAYS[schedule.handoffWeekday]} `}${schedule.handoffTime} (${schedule.timezone})`;

export const personName = (person: { id: string; name: string } | null | undefined, currentUserId: string | undefined) =>
  person ? (person.id === currentUserId ? "You" : person.name) : null;

export const nextPersonText = (scheduleName: string) => `next person in ${scheduleName}`;

/** "Primary, then Sam after 5 min". */
export const stepsText = (policy: Policy) =>
  policy.steps.map((step, index) => {
    if (!index) return step.targetName ?? "Someone removed";
    const name = step.targetName ?? "someone removed";
    return `then ${step.next ? `the ${nextPersonText(name)}` : name} after ${formatDuration(policy.steps[index - 1]!.waitMinutes)}`;
  }).join(", ");

export const usedForText = (policy: Policy) =>
  [...(policy.wholeProject ? ["Whole project"] : []), ...policy.services.map((service) => service.name)].join(", ");

/** "now", "in 4 min": time until a step, never 0. Rounded to the nearest: the clock on screen can be some seconds old. */
export function inMinutes(at: string, now: number): string {
  const ms = Date.parse(at) - now;
  return ms <= 0 ? "now" : `in ${formatDuration(Math.max(1, Math.round(ms / 60_000)))}`;
}

/** Who a test page went to. */
export const testPageText = ({ people }: { people: Array<{ name: string }> }) => `Test page on its way to ${people.map((person) => person.name).join(", ")}`;

/** The projects that use a schedule, or "" when none does. */
export const usedByText = (schedule: Schedule) =>
  [...schedule.usedBy.map((project) => project.name), ...(schedule.usedByOthers ? [schedule.usedBy.length ? "other projects" : "Other projects"] : [])].join(", ");
