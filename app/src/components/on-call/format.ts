import type { Policy, Schedule } from "@/hooks/use-on-call";
import { formatDuration } from "@/components/maintenance/format";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const weekdayOptions = [1, 2, 3, 4, 5, 6, 0].map((day) => ({ value: String(day), label: WEEKDAYS[day]! }));

const DAY = 86_400_000;

/** "Mon 09:00" within the next six days, else "Mon, 4 Jan, 09:00": a bare weekday further away would be ambiguous. In the viewer's time zone. */
export function shiftTime(value: string, now = Date.now()): string {
  const at = new Date(value);
  const time = { weekday: "short", hour: "2-digit", minute: "2-digit" } as const;
  return at.toLocaleString(undefined, Math.abs(at.getTime() - now) < 6 * DAY ? time : { ...time, day: "numeric", month: "short" });
}

/** "Changes weekly, Monday 09:00 (Europe/Berlin)". */
export const rotationText = (schedule: Pick<Schedule, "rotation" | "handoffTime" | "handoffWeekday" | "timezone">) =>
  `Changes ${schedule.rotation}, ${schedule.handoffWeekday === null ? "" : `${WEEKDAYS[schedule.handoffWeekday]} `}${schedule.handoffTime} (${schedule.timezone})`;

export const personName = (person: { id: string; name: string } | null | undefined, currentUserId: string | undefined) =>
  person ? (person.id === currentUserId ? "You" : person.name) : null;

/** "Primary, then Sam after 5 min". */
export const stepsText = (policy: Policy) =>
  policy.steps.map((step, index) => `${index ? `then ${step.targetName ?? "someone removed"} after ${formatDuration(policy.steps[index - 1]!.waitMinutes)}` : (step.targetName ?? "Someone removed")}`).join(", ");

export const usedForText = (policy: Policy) =>
  [...(policy.wholeProject ? ["Whole project"] : []), ...policy.services.map((service) => service.name)].join(", ");

/** "now", "in 4 min": time until a step, rounded up so it never says 0. */
export function inMinutes(at: string, now: number): string {
  const ms = Date.parse(at) - now;
  return ms <= 0 ? "now" : `in ${formatDuration(Math.ceil(ms / 60_000))}`;
}
