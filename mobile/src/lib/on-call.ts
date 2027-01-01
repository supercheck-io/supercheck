/** What the on-call screens say, in one place. */
import { duration, shiftTime } from "@/lib/format";
import type { CalendarShift, NotPaged, OnCall, OnCallSchedule, Paging, Person, Policy, ShiftView } from "@/lib/types";

export type Turn = { schedule: OnCallSchedule; startsAt: string; endsAt: string | null; then: Person | null };

/** This person's shifts over all schedules: those running now, the one that ends first on top, and those to come. */
export function turns({ schedules }: OnCall, now = Date.now()): { current: Turn[]; upcoming: Turn[] } {
  const all = schedules.flatMap((schedule) => schedule.mine.map((shift) => ({ schedule, ...shift }))).filter((turn) => !turn.endsAt || Date.parse(turn.endsAt) > now);
  const end = (turn: Turn) => (turn.endsAt ? Date.parse(turn.endsAt) : Infinity);
  return {
    current: all.filter((turn) => Date.parse(turn.startsAt) <= now).sort((a, b) => (end(a) === end(b) ? 0 : end(a) - end(b))),
    upcoming: all.filter((turn) => Date.parse(turn.startsAt) > now).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)),
  };
}

/** When someone's running shift ends, with their own shifts right after it. Null: they go on past the last one of `shifts`. */
export function turnEnd(shift: ShiftView, shifts: ShiftView[] = []): string | null {
  const first = shifts.findIndex((item) => item.person.id === shift.person.id && item.endsAt === shift.endsAt);
  if (first < 0) return shift.endsAt;
  let last = first;
  while (shifts[last + 1]?.person.id === shift.person.id && shifts[last + 1]!.startsAt === shifts[last]!.endsAt) last += 1;
  return last > first && last === shifts.length - 1 ? null : shifts[last]!.endsAt;
}

/** No end is in sight for someone who is alone on a schedule. */
export const onCallText = (turn: Turn) => (turn.endsAt ? `On call until ${shiftTime(turn.endsAt)}` : "You are on call");
/** "Payments. Then Sam". */
export const thenText = (turn: Turn) => `${turn.schedule.name}. ${turn.then ? `Then ${turn.then.name}` : turn.endsAt ? "Then nobody" : "Nobody takes over"}`;

export type Span = { label: string; startsAt: Date; endsAt: Date };
const HOUR = 3_600_000;

/** What can be handed over or taken over: the rest of the shift, or less. `day` is the one picked in the calendar. */
export function coverSpans(shift: { startsAt: string; endsAt: string }, now: Date, day?: { start: Date; end: Date }): Span[] {
  const endsAt = new Date(shift.endsAt);
  const running = Date.parse(shift.startsAt) <= now.getTime();
  const startsAt = running ? now : new Date(shift.startsAt);
  const whole = { label: running ? `Until ${shiftTime(endsAt, now)}` : "The whole shift", startsAt, endsAt };
  const today = day && day.start <= now && day.end > now;
  if (running && (!day || today)) {
    const hours = [1, 4, 8].map((count) => ({ label: count === 1 ? "For 1 hour" : `For ${count} hours`, startsAt, endsAt: new Date(now.getTime() + count * HOUR) }));
    return [whole, ...hours.filter((span) => span.endsAt < endsAt)];
  }
  if (!day) return [whole];
  const only = { startsAt: new Date(Math.max(startsAt.getTime(), day.start.getTime())), endsAt: new Date(Math.min(endsAt.getTime(), day.end.getTime())) };
  const name = day.start.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "short" });
  return only.startsAt.getTime() === startsAt.getTime() && only.endsAt.getTime() === endsAt.getTime() ? [whole] : [{ label: `Only ${name}`, ...only }, whole];
}

export const nameOf = (person: Person, userId: string | undefined) => (person.id === userId ? "You" : person.name);

/** "Alex, covering for Sam". */
export function shiftText(shift: CalendarShift, userId: string | undefined): string {
  if (!shift.person) return "Nobody";
  const covered = shift.coveringFor.map((person) => (person.id === userId ? "you" : person.name)).join(" and ");
  return `${nameOf(shift.person, userId)}${covered ? `, covering for ${covered}` : shift.coverId ? ", cover" : ""}`;
}

export const initials = (name: string) => {
  const words = name.trim().split(/\s+/);
  return ((words[0]?.[0] ?? "") + (words.length > 1 ? words.at(-1)![0]! : "")).toUpperCase() || "?";
};

/** A policy as rows: its steps, the repeat, and the admins at the end. `wait`: minutes after the row before it, null for the first. */
export function stepRows(policy: Policy, nowOn: (scheduleId: string) => Person | null | undefined, userId: string | undefined): { title: string; detail?: string; wait: number | null; kind: Policy["steps"][number]["targetType"] | "repeat" | "admins" }[] {
  const last = policy.steps.at(-1)?.waitMinutes ?? 0;
  return [
    ...policy.steps.map((step, index) => {
      const onCall = step.targetType === "schedule" && !step.next ? nowOn(step.targetId) : undefined;
      return {
        title: !step.targetName ? "Someone removed" : step.next ? `Next person in ${step.targetName}` : step.targetType === "user" ? nameOf({ id: step.targetId, name: step.targetName }, userId) : step.targetName,
        // Undefined while the schedules load: "nobody" would be a false alarm.
        detail: onCall === undefined ? undefined : onCall ? `${onCall.id === userId ? "You are" : `${onCall.name} is`} on call now` : "Nobody on call now",
        wait: index ? policy.steps[index - 1]!.waitMinutes : null,
        kind: step.targetType,
      };
    }),
    ...(policy.onePersonRounds ? [{ title: `Repeat, up to ${policy.onePersonRounds} rounds in all`, wait: last, kind: "repeat" as const }] : policy.repeatCount ? [{ title: policy.repeatCount === 1 ? "Repeat once" : `Repeat ${policy.repeatCount} times`, wait: last, kind: "repeat" as const }] : []),
    { title: "Project admins", wait: last, kind: "admins" as const },
  ];
}

/** "Still working on this? Without an answer, Sam is alerted in 4 min." */
export function questionText({ question, next }: Paging, userId: string | undefined, now = Date.now()): string | null {
  if (!question || !next) return null;
  const you = question.person.id === userId;
  const left = Date.parse(next.at) - now;
  const who = you && next.name === question.person.name ? "you are" : `${next.name ?? "the first person"} is`;
  return `${you ? "Still working on this?" : `${question.person.name} was asked if they are still working on this.`} Without an answer, ${who} alerted ${left <= 0 ? "now" : `in ${duration(left)}`}.`;
}

/** "Alerting you. Sam is next in 3 min." */
export function pagingText({ status, position, pagedNow, next }: Paging, userId: string | undefined, now = Date.now()): string {
  if (status === "exhausted") return "Everyone was alerted and nobody acknowledged.";
  if (status !== "paging" || !next) return "";
  if (position === 0 && !pagedNow) return "Alerting the person on call now.";
  const who = pagedNow?.person ? (pagedNow.person.id === userId ? "you" : pagedNow.person.name) : pagedNow?.channel?.name;
  const left = Date.parse(next.at) - now;
  const after = next.type === "admins" ? "The project admins are" : `${next.name ?? "The next person"} is`;
  return `${who && pagedNow?.quiet ? `${who === "you" ? "You were" : `${who} was`} told without an alarm.` : who ? `Alerting ${who}.` : "The last alert did not go out."} ${after} next ${left <= 0 ? "now" : `in ${duration(left)}`}.`;
}

/** Why nobody was paged, in the words of the incident page on the web. */
export function notPagedText(why: NotPaged): string {
  const text = whyText(why);
  return why.reopened ? text.replace("Nobody was", "After it was reopened, nobody was") : text;
}

function whyText({ reason, severity, policy }: NotPaged): string {
  switch (reason) {
    case "not_in_plan": return "Nobody was paged. On-call is not in your plan.";
    case "no_policy": return "Nobody was paged. No escalation policy covers this incident.";
    case "opened_before_policy": return `Nobody was paged. It opened before the policy ${policy?.name} covered it.`;
    case "severity_not_paged": return `Nobody was paged. ${severity?.toUpperCase()} incidents don't page anyone in this project.`;
    case "nobody_reachable": return `No step of ${policy?.name ?? "the policy"} reached anyone.`;
    case "acknowledged": return "Nobody was paged before the incident was acknowledged.";
    case "resolved": return "Nobody was paged before the incident was resolved.";
    case "severity_lowered": return "Nobody was paged before its severity was lowered.";
    case "too_old": return "Nobody was paged. Paging doesn't start for an incident that has been open for more than 2 days.";
    case "maintenance": return "Nobody has been paged yet. Paging waits until the maintenance ends.";
    case "checks_off": return "Nobody has been paged yet. Paging waits while every check behind this incident is paused or deleted.";
    default: return "";
  }
}
