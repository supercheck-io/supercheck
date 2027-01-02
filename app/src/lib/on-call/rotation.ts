/** Who is on call at a given time. Pure: the engine, the pages and the API all ask this. */
import type { OnCallRotation } from "@/db/schema/on-call";
import { dateMs, isoDate, zonedTimeToUtc } from "@/lib/maintenance/occurrence";

export type Cover = { id?: string; userId: string; startsAt: Date; endsAt: Date };
export type Rotation = {
  timezone: string;
  rotation: OnCallRotation;
  /** "HH:MM" in the schedule's zone. */
  handoffTime: string;
  /** "YYYY-MM-DD", the local date the first member starts a shift. */
  anchorDate: string;
  memberIds: string[];
  /** Oldest first: the newest one wins where two overlap. */
  overrides: Cover[];
  /** People who lost access or are banned: the next one in the rotation takes their turn, so nobody else's shifts move. */
  unavailable?: ReadonlySet<string>;
};
export type Shift = { userId: string; startsAt: Date; endsAt: Date; override: boolean; coverId?: string };

const DAY = 86_400_000;
const shiftDays = (rotation: OnCallRotation) => (rotation === "weekly" ? 7 : 1);
const mod = (n: number, size: number) => ((n % size) + size) % size;

/** Start of the shift `index` handovers after the anchor (negative = before it). */
function handoff(r: Pick<Rotation, "timezone" | "rotation" | "handoffTime" | "anchorDate">, index: number): Date {
  return zonedTimeToUtc(isoDate(dateMs(r.anchorDate) + index * shiftDays(r.rotation) * DAY), r.handoffTime, r.timezone);
}

function rotationIndex(r: Rotation, at: Date): number {
  // A zone is at most 14 hours off UTC, so the estimate is off by one shift at most, two with a clock change.
  let index = Math.floor((at.getTime() - dateMs(r.anchorDate)) / (shiftDays(r.rotation) * DAY));
  while (handoff(r, index) > at) index -= 1;
  while (handoff(r, index + 1) <= at) index += 1;
  return index;
}

/** The person on call at `at` and the time around it that nobody else is; null when nobody is. */
export function onCallAt(r: Rotation, at: Date): Shift | null {
  const away = (userId: string) => Boolean(r.unavailable?.has(userId));
  const overrides = r.overrides.filter((o) => !away(o.userId));
  const cover = overrides.findLastIndex((o) => o.startsAt <= at && o.endsAt > at);
  const active = overrides[cover];
  if (!active && r.memberIds.every(away)) return null;
  const index = active ? 0 : rotationIndex(r, at);
  let { startsAt, endsAt } = active ?? { startsAt: handoff(r, index), endsAt: handoff(r, index + 1) };
  // Cover by someone who cannot be paged: whoever they cover for is still off, so it is the next person's turn.
  const lost = !active && r.overrides.some((o) => o.startsAt <= at && o.endsAt > at);
  // Newer cover, or any cover for a rotation shift, cuts the time around `at`.
  for (const other of active ? overrides.slice(cover + 1) : r.overrides) {
    if (other.startsAt > at && other.startsAt < endsAt) endsAt = other.startsAt;
    if (other.endsAt <= at && other.endsAt > startsAt) startsAt = other.endsAt;
    if (!active && other.startsAt <= at && other.endsAt > at) {
      if (other.startsAt > startsAt) startsAt = other.startsAt;
      if (other.endsAt < endsAt) endsAt = other.endsAt;
    }
  }
  const turn = mod(index, r.memberIds.length);
  const order = [...r.memberIds.slice(turn), ...r.memberIds.slice(0, turn)].filter((id) => !away(id));
  const stepsIn = (lost && order.find((id) => id !== r.memberIds[turn])) || order[0]!;
  return { userId: active?.userId ?? stepsIn, startsAt, endsAt, override: Boolean(active), coverId: active?.id };
}

/** Who to page at `at`, one after the other: whoever is on call, then the rotation from the next turn on. Someone who is covered comes last. */
export function pagingOrder(r: Rotation, at: Date): string[] {
  const now = onCallAt(r, at);
  if (!now) return [];
  const turn = r.memberIds.length ? mod(rotationIndex(r, at), r.memberIds.length) + 1 : 0;
  return [...new Set([now.userId, ...r.memberIds.slice(turn), ...r.memberIds.slice(0, turn)])].filter((id) => !r.unavailable?.has(id));
}

/** How many times one person on call is paged when a policy asks for the next person. Nobody can take over from them, so the repeats of the policy do not count. */
export const ONE_PERSON_ROUNDS = 10;

/** Every shift from the one at `from` until `to`. */
export function shiftsBetween(r: Rotation, from: Date, to: Date): Shift[] {
  const shifts: Shift[] = [];
  for (let at = from; at < to; ) {
    const shift = onCallAt(r, at);
    if (!shift) {
      // Nobody without members who can be paged: jump to the next cover.
      const next = r.overrides.filter((o) => !r.unavailable?.has(o.userId)).map((o) => o.startsAt).filter((start) => start > at).sort((a, b) => a.getTime() - b.getTime())[0];
      if (!next) break;
      at = next;
      continue;
    }
    shifts.push(shift);
    at = shift.endsAt;
  }
  return shifts;
}

/**
 * Anchor date for a new or edited schedule: whoever is on call now stays on call. When that person was taken out, the
 * next one of the old order who is still in it takes over; a new schedule starts with its first member.
 */
export function anchorFor(
  next: Pick<Rotation, "timezone" | "rotation" | "handoffTime" | "memberIds"> & { handoffWeekday?: number | null },
  previous: Rotation | null,
  now: Date,
): string {
  let current = 0;
  if (previous?.memberIds.length) {
    const start = rotationIndex(previous, now);
    const stays = previous.memberIds.map((_, i) => previous.memberIds[mod(start + i, previous.memberIds.length)]!).find((id) => next.memberIds.includes(id));
    current = stays ? next.memberIds.indexOf(stays) : 0;
  }
  // The latest handover that has passed: at most a week and a day of zone offset ago.
  let day = dateMs(isoDate(now.getTime())) + DAY;
  while ((next.rotation === "weekly" && new Date(day).getUTCDay() !== next.handoffWeekday) || zonedTimeToUtc(isoDate(day), next.handoffTime, next.timezone) > now) day -= DAY;
  return isoDate(day - current * shiftDays(next.rotation) * DAY);
}

export type CalendarShift = { userId: string | null; startsAt: Date; endsAt: Date; coverId: string | null; /** Whose turns this cover takes. */ coveringFor: string[] };

/** Everything between `from` and `to` without holes: shifts with their real start and end, and the time nobody is on call. */
export function calendarShifts(r: Rotation, from: Date, to: Date): CalendarShift[] {
  const out: CalendarShift[] = [];
  const gap = (startsAt: Date, endsAt: Date) => { if (endsAt > startsAt) out.push({ userId: null, startsAt, endsAt, coverId: null, coveringFor: [] }); };
  let at = from;
  for (const shift of shiftsBetween(r, from, to)) {
    gap(at, shift.startsAt);
    const turns = shift.override ? shiftsBetween({ ...r, overrides: [] }, shift.startsAt > from ? shift.startsAt : from, shift.endsAt < to ? shift.endsAt : to) : [];
    out.push({ userId: shift.userId, startsAt: shift.startsAt, endsAt: shift.endsAt, coverId: shift.coverId ?? null, coveringFor: [...new Set(turns.map((turn) => turn.userId))].filter((id) => id !== shift.userId) });
    at = shift.endsAt;
  }
  gap(at, to);
  return out;
}

/** The schedule's daily handover time on every day of the range, also on days without a change: a calendar gives each day to whoever is on call then. */
export function handoversBetween(r: Pick<Rotation, "handoffTime" | "timezone">, from: Date, to: Date): Date[] {
  const times: Date[] = [];
  // A day more on both sides: the date in the schedule's zone can be the one before or after.
  for (let day = from.getTime() - DAY; day < to.getTime() + DAY; day += DAY) {
    const at = zonedTimeToUtc(isoDate(day), r.handoffTime, r.timezone);
    if (at >= from && at < to) times.push(at);
  }
  return times;
}
