import { and, desc, eq, getTableColumns, gt, gte, isNull, lt, lte, ne, or, sql } from "drizzle-orm";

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
 * When maintenance covered one monitor inside [from, to] (ms), for the detail page charts. The caller has already
 * checked that the monitor belongs to this organization and project.
 */
export async function listMonitorMaintenanceSpans(
  scope: { organizationId: string; projectId: string; monitorId: string },
  from: number,
  to: number,
): Promise<MaintenanceSpan[]> {
  // As the database writes it: an address can carry the id in capitals.
  const monitorId = scope.monitorId.toLowerCase();
  return (await listMaintenanceSpansOfMonitors({ ...scope, monitorIds: [monitorId] }, from, to)).get(monitorId) ?? [];
}

/**
 * The same for many monitors of one project, with the same two queries. Windows keep only their current occurrence, so a
 * recurring window's earlier occurrences are expanded from its schedule. Cancelled windows are left out. The query is
 * scoped to organization and project again, so a window of another project never shows.
 */
export async function listMaintenanceSpansOfMonitors(
  scope: { organizationId: string; projectId: string; monitorIds: string[] },
  from: number,
  to: number,
): Promise<Map<string, MaintenanceSpan[]>> {
  const spansOf = new Map<string, MaintenanceSpan[]>();
  if (scope.monitorIds.length === 0) return spansOf;
  const ids = sql.join(scope.monitorIds.map((id) => sql`${id}::uuid`), sql`, `);
  // The monitors a window names: the monitor itself, or a service it is mapped to.
  const named = sql`(
    SELECT t.target_id AS monitor_id FROM maintenance_window_targets t
      WHERE t.window_id = ${maintenanceWindows.id} AND t.target_type = 'monitor' AND t.target_id IN (${ids})
    UNION
    SELECT r.resource_id FROM maintenance_window_targets t
      JOIN sre_service_resources r ON r.service_id = t.target_id AND r.resource_type = 'monitor' AND r.resource_id IN (${ids})
      WHERE t.window_id = ${maintenanceWindows.id} AND t.target_type = 'service'
  )`;
  const rows = await db
    .select({ ...getTableColumns(maintenanceWindows), named: sql<string[]>`(SELECT coalesce(jsonb_agg(n.monitor_id), '[]'::jsonb) FROM ${named} n)` })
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
        // Windows that cover one of the monitors: project scope, or named.
        sql`(${maintenanceWindows.scope} = 'project' OR EXISTS (SELECT 1 FROM ${named} n))`,
      ),
    )
    .orderBy(desc(maintenanceWindows.id))
    .limit(MAX_WINDOWS * scope.monitorIds.length);

  const addTo = (monitorIds: string[], start: number, end: number) => {
    if (end <= from || start >= to || end <= start) return;
    for (const id of monitorIds) spansOf.set(id, [...(spansOf.get(id) ?? []), { start: Math.max(start, from), end: Math.min(end, to) }]);
  };
  for (const row of rows) {
    const covered = row.scope === "project" ? scope.monitorIds : row.named;
    const add = (start: number, end: number) => addTo(covered, start, end);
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
      add(Math.max(occurrence.startsAt.getTime(), floor), occurrence.endsAt.getTime());
    }
  }
  // Status-page scheduled maintenance over the monitor's components mutes checks too (predicate.ts). A resolved one only
  // covered until it was resolved, and none covered before it was created (one may be posted after its start).
  const scheduled = await db.execute<{ monitor_id: string; start: Date | string; end: Date | string }>(sql`
    SELECT DISTINCT scm.monitor_id, i.scheduled_for, GREATEST(i.scheduled_for, coalesce(i.created_at, i.scheduled_for)) AS start,
      CASE WHEN i.status = 'resolved' THEN LEAST(i.scheduled_until, coalesce(i.resolved_at, i.scheduled_until)) ELSE i.scheduled_until END AS end
    FROM incidents i
    JOIN incident_components ic ON ic.incident_id = i.id
    JOIN status_page_component_monitors scm ON scm.component_id = ic.component_id AND scm.monitor_id IN (${ids})
    WHERE i.scheduled_for < ${new Date(to).toISOString()}::timestamptz
      AND i.scheduled_until > ${new Date(from).toISOString()}::timestamptz
    ORDER BY i.scheduled_for DESC
    LIMIT ${MAX_WINDOWS * scope.monitorIds.length}`);
  for (const row of scheduled) addTo([row.monitor_id], new Date(row.start).getTime(), new Date(row.end).getTime());
  for (const [id, spans] of spansOf) spansOf.set(id, mergeSpans(spans));
  return spansOf;
}
