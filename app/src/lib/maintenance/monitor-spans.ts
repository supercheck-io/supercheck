import { and, desc, eq, gt, gte, isNull, lt, lte, ne, or, sql } from "drizzle-orm";

import { maintenanceWindows } from "@/db/schema";
import { db } from "@/utils/db";
import { occurrenceAtOrAfter, type WindowSchedule } from "./occurrence";

export type MaintenanceSpan = { start: number; end: number };

const MAX_WINDOWS = 100;
const MAX_OCCURRENCES_PER_WINDOW = 400;
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Sorted spans with overlaps joined, so two windows over the same hour draw one band. */
export function mergeSpans(spans: MaintenanceSpan[]): MaintenanceSpan[] {
  const merged: MaintenanceSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

/**
 * When maintenance covered one monitor inside [from, to] (ms), for the detail page charts. Windows keep only their
 * current occurrence, so a recurring window's earlier occurrences are expanded from its schedule. Cancelled windows are
 * left out. The caller has already checked that the monitor belongs to this organization and project; the query is
 * scoped to both again, so a window of another project never shows.
 */
export async function listMonitorMaintenanceSpans(
  scope: { organizationId: string; projectId: string; monitorId: string },
  from: number,
  to: number,
): Promise<MaintenanceSpan[]> {
  const rows = await db
    .select()
    .from(maintenanceWindows)
    .where(
      and(
        eq(maintenanceWindows.organizationId, scope.organizationId),
        eq(maintenanceWindows.projectId, scope.projectId),
        isNull(maintenanceWindows.cancelledAt),
        // A day of slack: startsOn is a local date, and a zone ahead of UTC can be a day ahead of it.
        lte(maintenanceWindows.startsOn, isoDate(to + 86_400_000)),
        or(isNull(maintenanceWindows.endsOn), gte(maintenanceWindows.endsOn, isoDate(from - 8 * 86_400_000))),
        // A one-off window counts only when it overlaps the range, so old finished ones never fill the limit.
        or(
          ne(maintenanceWindows.recurrence, "once"),
          and(lt(maintenanceWindows.occurrenceStartsAt, new Date(to)), gt(maintenanceWindows.occurrenceEndsAt, new Date(from))),
        ),
        // Windows that cover the monitor: project scope, the monitor itself, or a service it is mapped to.
        sql`(${maintenanceWindows.scope} = 'project' OR EXISTS (
          SELECT 1 FROM maintenance_window_targets t WHERE t.window_id = ${maintenanceWindows.id} AND (
            (t.target_type = 'monitor' AND t.target_id = ${scope.monitorId}::uuid)
            OR (t.target_type = 'service' AND EXISTS (SELECT 1 FROM sre_service_resources r WHERE r.service_id = t.target_id AND r.resource_type = 'monitor' AND r.resource_id = ${scope.monitorId}::uuid))
          )))`,
      ),
    )
    .orderBy(desc(maintenanceWindows.id))
    .limit(MAX_WINDOWS);

  const spans: MaintenanceSpan[] = [];
  const add = (start: number, end: number) => {
    if (end > from && start < to) spans.push({ start: Math.max(start, from), end: Math.min(end, to) });
  };
  for (const row of rows) {
    // Never before the window existed: a window created today with an old startsOn did not cover past outages.
    const createdAt = row.createdAt.getTime();
    if (row.recurrence === "once") {
      if (row.occurrenceStartsAt && row.occurrenceEndsAt) add(Math.max(row.occurrenceStartsAt.getTime(), createdAt), row.occurrenceEndsAt.getTime());
      continue;
    }
    const schedule: WindowSchedule = {
      recurrence: row.recurrence,
      timezone: row.timezone,
      localStartTime: row.localStartTime.slice(0, 5),
      durationMinutes: row.durationMinutes,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      weekdays: row.weekdays,
      monthDay: row.monthDay,
    };
    const floor = Math.max(from, createdAt);
    // The stored occurrence has the real times (ended or extended early included): it replaces the rebuilt one.
    const stored = row.occurrenceStartsAt && row.occurrenceEndsAt ? { start: row.occurrenceStartsAt.getTime(), end: row.occurrenceEndsAt.getTime() } : null;
    // A stored future occurrence starts after the range: add() keeps only the overlapping part, if any.
    if (stored) add(Math.max(stored.start, floor), stored.end);
    // shortcut: earlier occurrences are rebuilt from the current schedule (none are stored), so a schedule edit moves them; keep a history table if that matters.
    let cursor = new Date(floor);
    for (let i = 0; i < MAX_OCCURRENCES_PER_WINDOW; i++) {
      const occurrence = occurrenceAtOrAfter(schedule, cursor);
      if (!occurrence || occurrence.startsAt.getTime() >= to) break;
      cursor = occurrence.endsAt;
      if (stored && occurrence.startsAt.getTime() < stored.end && occurrence.endsAt.getTime() > stored.start) continue;
      const start = Math.max(occurrence.startsAt.getTime(), floor);
      if (occurrence.endsAt.getTime() > start && start < to) spans.push({ start, end: Math.min(occurrence.endsAt.getTime(), to) });
    }
  }
  // Status-page scheduled maintenance over the monitor's components mutes checks too (predicate.ts). A resolved one only
  // covered until it was resolved, and none covered before it was created (one may be posted after its start).
  const scheduled = await db.execute<{ start: Date | string; end: Date | string }>(sql`
    SELECT GREATEST(i.scheduled_for, coalesce(i.created_at, i.scheduled_for)) AS start,
      CASE WHEN i.status = 'resolved' THEN LEAST(i.scheduled_until, coalesce(i.resolved_at, i.scheduled_until)) ELSE i.scheduled_until END AS end
    FROM incidents i
    WHERE i.scheduled_for < ${new Date(to).toISOString()}::timestamptz
      AND i.scheduled_until > ${new Date(from).toISOString()}::timestamptz
      AND EXISTS (
        SELECT 1 FROM incident_components ic
        JOIN status_page_component_monitors scm ON scm.component_id = ic.component_id
        WHERE ic.incident_id = i.id AND scm.monitor_id = ${scope.monitorId}::uuid
      )
    ORDER BY i.scheduled_for DESC
    LIMIT ${MAX_WINDOWS}`);
  for (const row of scheduled) {
    const start = new Date(row.start).getTime();
    const end = new Date(row.end).getTime();
    if (end > start) add(start, end);
  }
  return mergeSpans(spans);
}
