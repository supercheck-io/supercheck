import { pageDayKey, statusPageTimeZone } from "./incident-schedule";
import { zonedTimeToUtc } from "./maintenance/occurrence";

export type DailyCheckCounts = {
  date: string;
  totalChecks: number;
  successfulChecks: number;
};

/** Check-weighted availability; missing observations never imply uptime. */
export function checkUptimePercentage(days: DailyCheckCounts[]): number | null {
  const total = days.reduce((sum, day) => sum + day.totalChecks, 0);
  if (total === 0) return null;
  return (
    (days.reduce((sum, day) => sum + day.successfulChecks, 0) / total) * 100
  );
}

export type MonitorDayCounts = {
  weight: number;
  totalChecks: number;
  successfulChecks: number;
};

/**
 * Combine one day's per-monitor counts the way the component status is
 * aggregated, so the bar agrees with the badge. worst_case/majority_vote pick
 * the monitor at the failureThreshold-th worst / median position, best_case the
 * best, weighted_average takes the weighted mean of per-monitor ratios.
 * shortcut: majority_vote uses the median monitor, not a per-bucket vote.
 */
export function combineMonitorDay(
  allMonitors: MonitorDayCounts[],
  method: string,
  failureThreshold: number,
): { totalChecks: number; successfulChecks: number } {
  // A monitor with no checks that day says nothing; selecting it would turn an observed day grey.
  const observed = allMonitors.filter((m) => m.totalChecks > 0);
  // No observed check at all (e.g. only maintenance) is no data for every method, never a fabricated 100%.
  if (observed.length === 0) return { totalChecks: 0, successfulChecks: 0 };
  const monitors = observed;
  const ratio = (m: MonitorDayCounts) =>
    m.totalChecks === 0 ? 1 : m.successfulChecks / m.totalChecks;
  // Like the status aggregator for every method: fewer failing monitors than the threshold keep the component up.
  // shortcut: counts monitors with any downtime that day, not monitors down at the same time; a per-check
  // timeline would be exact if two monitors failing at different hours ever matter.
  const clean = monitors.filter((m) => ratio(m) < 1).length < Math.max(failureThreshold, 1);
  if (method === "weighted_average") {
    // A fixed scale, so clean and failing days weigh the same in the 90-day sum.
    if (clean) return { totalChecks: 10000, successfulChecks: 10000 };
    // Weight monitors equally per check ratio (as the status aggregator does), not per check volume.
    const weights = monitors.reduce((sum, m) => sum + m.weight, 0) || 1;
    const mean = monitors.reduce((sum, m) => sum + m.weight * ratio(m), 0) / weights;
    return { totalChecks: 10000, successfulChecks: Math.round(mean * 10000) };
  }
  const worstFirst = [...monitors].sort((a, b) => ratio(a) - ratio(b));
  const index =
    method === "best_case"
      ? worstFirst.length - 1
      : method === "majority_vote"
        ? Math.floor((worstFirst.length - 1) / 2) // lower median: ties resolve to the worse monitor
        : Math.min(Math.max(failureThreshold, 1), worstFirst.length) - 1;
  // The selected monitor's volume either way, so a clean day weighs the same as a failing one in the 90-day sum.
  const { totalChecks, successfulChecks } = worstFirst[index];
  return { totalChecks, successfulChecks: clean ? totalChecks : successfulChecks };
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** Share of partial-outage time counted as downtime; major outage counts in full (as Atlassian Statuspage does). */
const PARTIAL_OUTAGE_WEIGHT = 0.3;
/** Weighted downtime in a day at which a manual component's bar turns red instead of yellow. */
const RED_AFTER_MINUTES = 60;

export type BarLevel = "operational" | "minor" | "critical" | "maintenance" | "nodata";

export type BarIncident = {
  id: string;
  name: string;
  impact: string;
  status: string;
  createdAt: Date | string | null;
  resolvedAt: Date | string | null;
  updatedAt?: Date | string | null;
  scheduledFor?: Date | string | null;
  scheduledUntil?: Date | string | null;
  /** What the component showed while the incident was open. Older rows without it fall back to the impact. */
  componentStatus?: string | null;
  /** Periods the incident was open (ISO start, end or null while open), from its status history. */
  openIntervals?: Array<[string, string | null]>;
};

export type UptimeDay = {
  /** The page-zone calendar day, carried at its UTC midnight so stepping whole days never crosses a DST change. */
  date: Date;
  level: BarLevel;
  /** Uptime for the day: check-based for monitored components, weighted downtime for manual ones. */
  uptime: number | null;
  incidents: Array<{ id: string; name: string; level: BarLevel }>;
};

type Kind = "major" | "partial" | "degraded" | "maintenance" | "none";
const STATUS_KIND: Record<string, Kind> = {
  major_outage: "major",
  partial_outage: "partial",
  degraded_performance: "degraded",
  under_maintenance: "maintenance",
};
const IMPACT_KIND: Record<string, Kind> = { critical: "major", major: "partial", minor: "degraded" };
const KIND_LEVEL: Record<Kind, BarLevel> = {
  major: "critical",
  partial: "minor",
  degraded: "minor",
  maintenance: "maintenance",
  none: "operational",
};

const time = (value: Date | string | null | undefined) => (value ? new Date(value).getTime() : null);

function kindOf(incident: BarIncident): Kind {
  if (incident.scheduledFor) return "maintenance";
  // The impact stands in only for older rows without a component status; "operational" means no effect.
  return incident.componentStatus
    ? (STATUS_KIND[incident.componentStatus] ?? "none")
    : (IMPACT_KIND[incident.impact] ?? "none");
}

/** When the incident affected the component: its open periods, or none for maintenance that has not started. */
function incidentSpans(incident: BarIncident, now: number): Array<[number, number]> {
  if (incident.status === "scheduled") return [];
  // A resolved incident's last open period ends at its resolution; an open one's runs until now.
  const finalEnd =
    time(incident.resolvedAt) ?? (incident.status === "resolved" ? (time(incident.updatedAt) ?? null) : now);
  // With history loaded, an empty list means it was never open (posted already resolved).
  if (!incident.scheduledFor && incident.openIntervals) {
    return incident.openIntervals.flatMap(([from, to]): Array<[number, number]> => {
      const start = time(from)!;
      const end = Math.min(time(to) ?? finalEnd ?? start, now);
      return end > start ? [[start, end]] : [];
    });
  }
  const span = incidentSpan(incident, now);
  return span ? [span] : [];
}

function incidentSpan(incident: BarIncident, now: number): [number, number] | null {
  const maintenance = Boolean(incident.scheduledFor);
  const start = maintenance ? time(incident.scheduledFor) : time(incident.createdAt);
  if (start === null || start > now) return null;
  if (incident.status === "scheduled") return null;
  // Resolved rows from before resolvedAt was always set end at their last change; open ones run until now.
  const end =
    time(incident.resolvedAt) ??
    (incident.status === "resolved" ? (time(incident.updatedAt) ?? start) : now);
  return end > start ? [start, Math.min(end, now)] : null;
}

/** Total length of the union of intervals clipped to [from, to). */
function covered(intervals: Array<[number, number]>, from: number, to: number) {
  const clipped = intervals
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of clipped) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/** Day boundaries (epoch ms) by `zone|today`, bounded so a long-running server never grows it unchecked. */
const boundsCache = new Map<string, number[]>();

/**
 * 90 days of bars for one component, ending today in the page's `timeZone` (UTC when unset), so a bar's day and
 * its incident markers group a date the way the past-incidents list does.
 * - Monitored (`metrics` given): coloured by the day's checks; a day without checks has no data, and uptime is
 *   successful checks over total checks. Stored aggregates are UTC days, so a bar shows the aggregate stored under
 *   its date; they are not re-bucketed.
 * - Manual: from the status updates that affected the component, timed by minutes in each status. Major outage
 *   counts fully and partial outage 30%; degraded performance and maintenance are not downtime. A day is yellow for
 *   any downtime or degraded time, red from an hour of weighted downtime, blue for maintenance only. Days before
 *   `startedAt` have no data. `currentStatus` colours today when it was set by hand with no update behind it.
 */
export function buildUptimeDays({
  now: nowDate = new Date(),
  startedAt,
  incidents,
  metrics,
  currentStatus,
  timeZone,
}: {
  now?: Date;
  startedAt: Date | string | null;
  incidents: BarIncident[];
  metrics?: DailyCheckCounts[];
  currentStatus?: string;
  timeZone?: string | null;
}): { days: UptimeDay[]; uptime: number | null } {
  const now = nowDate.getTime();
  const zone = statusPageTimeZone(timeZone);
  const todayKey = pageDayKey(nowDate, zone);
  // A day key is a calendar day; a UTC midnight carries it so stepping whole days never drifts across a DST change.
  const keyAt = (offset: number) =>
    new Date(Date.parse(`${todayKey}T00:00:00Z`) - offset * DAY_MS).toISOString().slice(0, 10);
  const dayStart = (key: string) =>
    zone === "UTC" ? Date.parse(`${key}T00:00:00Z`) : zonedTimeToUtc(key, "00:00", zone).getTime();
  // 90 days plus the start of the day after the last, so the last bar ends at a real boundary.
  // Every component on a page shares them, so they are computed once per zone and day.
  const boundsKey = `${zone}|${todayKey}`;
  let bounds = boundsCache.get(boundsKey);
  if (!bounds) {
    bounds = Array.from({ length: 91 }, (_, index) => dayStart(keyAt(89 - index)));
    if (boundsCache.size >= 64) boundsCache.clear();
    boundsCache.set(boundsKey, bounds);
  }
  const windowStart = bounds[0]!;
  const spans = incidents.flatMap((incident) =>
    incidentSpans(incident, now).map((span) => ({ incident, kind: kindOf(incident), span })),
  );
  const of = (...kinds: Kind[]) => spans.filter((entry) => kinds.includes(entry.kind)).map((entry) => entry.span);
  const weightedDowntime = (from: number, to: number) => {
    const major = covered(of("major"), from, to);
    return major + PARTIAL_OUTAGE_WEIGHT * (covered(of("major", "partial"), from, to) - major);
  };
  const byDate = new Map((metrics ?? []).map((metric) => [metric.date, metric]));
  const start = time(startedAt) ?? now;

  const days = Array.from({ length: 90 }, (_, index): UptimeDay => {
    const dayStartMs = bounds[index]!;
    const date = new Date(`${keyAt(89 - index)}T00:00:00Z`);
    const dayEnd = Math.min(bounds[index + 1]!, now);
    const dayIncidents = [
      ...new Map(
        spans
          .filter(({ span }) => span[0] < dayEnd && span[1] > dayStartMs)
          .map(({ incident, kind }) => [incident.id, { id: incident.id, name: incident.name, level: KIND_LEVEL[kind] }]),
      ).values(),
    ];
    if (metrics) {
      const metric = byDate.get(date.toISOString().slice(0, 10));
      const uptime = checkUptimePercentage(metric ? [metric] : []);
      const level: BarLevel = uptime === null ? "nodata" : uptime === 100 ? "operational" : uptime === 0 ? "critical" : "minor";
      return { date, level, uptime, incidents: dayIncidents };
    }
    const from = Math.max(dayStartMs, start);
    if (dayEnd <= from) return { date, level: "nodata", uptime: null, incidents: [] };
    const downtime = weightedDowntime(from, dayEnd);
    const degraded = covered(of("degraded"), from, dayEnd) > 0;
    const maintenance = covered(of("maintenance"), from, dayEnd) > 0;
    let level: BarLevel =
      downtime >= RED_AFTER_MINUTES * MINUTE_MS ? "critical" : downtime > 0 || degraded ? "minor" : maintenance ? "maintenance" : "operational";
    // A status set by hand has no start time, so it colours today only and is left out of uptime.
    // shortcut: no component status history; record status changes if owners need hand-set outages timed.
    if (index === 89 && currentStatus) {
      const current = KIND_LEVEL[STATUS_KIND[currentStatus] ?? "none"];
      const rank: BarLevel[] = ["operational", "maintenance", "minor", "critical"];
      if (rank.indexOf(current) > rank.indexOf(level)) level = current;
    }
    return { date, level, uptime: (1 - downtime / (dayEnd - from)) * 100, incidents: dayIncidents };
  });

  if (metrics) {
    const inWindow = new Set(days.map((day) => day.date.toISOString().slice(0, 10)));
    return { days, uptime: checkUptimePercentage(metrics.filter((metric) => inWindow.has(metric.date))) };
  }
  const from = Math.max(windowStart, start);
  if (now <= from) return { days, uptime: null };
  return { days, uptime: Math.max(0, (1 - weightedDowntime(from, now) / (now - from)) * 100) };
}
