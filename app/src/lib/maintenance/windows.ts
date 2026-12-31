import { and, count, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  incidentComponents,
  incidentUpdates,
  incidents as statusPageIncidents,
  maintenanceWindows,
  maintenanceWindowStatusPages,
  maintenanceWindowTargets,
  statusPageComponents,
  statusPageNotificationEvents,
  statusPages,
} from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { createLogger } from "@/lib/logger/index";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { lapsedWriteBlock, type SubscriptionRequiredResult } from "@/lib/sre/lapsed-org-gate";
import { resolveIncidentResources } from "@/lib/sre/incident-resources";
import { checkMaintenanceWriteRateLimit } from "@/lib/sre/sre-rate-limiter";
import { createStatusPageIncident, findStatusPageTargetError, notifyLimitFailure, type StatusPageIncidentActor } from "@/lib/status-page-incident-core";
import { getSystemMessages, postCreatedBodies, postCreatedBody } from "@/lib/status-page-system-messages";
import { maintenanceNotificationFields, maintenanceReminderFields } from "@/lib/status-page-incident-update";
import { lockStatusPageComponents, restoreResolvedIncidentComponents } from "@/lib/status-page-reconciliation";
import { db } from "@/utils/db";
import { occurrenceAtOrAfter, validateSchedule, type Occurrence, type WindowSchedule } from "./occurrence";
import { publishSeries } from "./status-page-posts";

const logger = createLogger({ module: "maintenance-windows" }) as { error: (data: unknown, message?: string) => void };

/** Windows that are not completed or cancelled, per project; and targets per window (spec M11). */
export const MAX_LIVE_WINDOWS = 100;
export const MAX_WINDOW_TARGETS = 500;
const MINUTE = 60_000;

// Lowercase, as Postgres returns them.
const uuid = z.string().guid().transform((value) => value.toLowerCase());
const targetsSchema = z.object({
  serviceIds: z.array(uuid).max(MAX_WINDOW_TARGETS).default([]),
  monitorIds: z.array(uuid).max(MAX_WINDOW_TARGETS).default([]),
});
// Far-future years overflow the occurrence maths (year 9999 was an internal error), so dates stop at 2100.
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((value) => value <= "2100-12-31", "Use a date before 2101");
const scheduleFields = {
  recurrence: z.enum(["once", "daily", "weekly", "monthly"]),
  timezone: z.string().trim().min(1).max(64),
  localStartTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"),
  durationMinutes: z.number().int(),
  startsOn: localDate,
  endsOn: localDate.nullish(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).nullish(),
  monthDay: z.number().int().nullish(),
};

const titleSchema = z.string().trim().min(1, "Title is required").max(200, "Title must be at most 200 characters");
const descriptionSchema = z.string().trim().max(2000, "Description must be at most 2000 characters");

// Strict: a misspelled field on a create would be dropped, leaving a window that is not what the caller asked for.
export const windowInputSchema = z.strictObject({
  title: titleSchema,
  description: descriptionSchema.nullish(),
  scope: z.enum(["project", "services", "monitors"]),
  targets: targetsSchema.default({ serviceIds: [], monitorIds: [] }),
  ...scheduleFields,
  /** Post a scheduled maintenance to these pages: once for a one-off window, once per occurrence for a series. */
  statusPages: z.array(z.object({ statusPageId: uuid, componentIds: z.array(uuid).min(1).max(100) })).max(10)
    .refine((pages) => new Set(pages.map((page) => page.statusPageId)).size === pages.length, "List each status page once")
    .default([]),
  notifySubscribers: z.boolean().default(false),
});
export const windowUpdateSchema = z.object({
  title: titleSchema.optional(),
  description: descriptionSchema.nullish(),
  scope: z.enum(["project", "services", "monitors"]).optional(),
  targets: targetsSchema.optional(),
  ...Object.fromEntries(Object.entries(scheduleFields).map(([key, schema]) => [key, schema.optional()])) as {
    [K in keyof typeof scheduleFields]: z.ZodOptional<(typeof scheduleFields)[K]>;
  },
  /** A window on a status page: whether its maintenance start, end and cancel notices notify subscribers. */
  notifySubscribers: z.boolean().optional(),
});
export const extendSchema = z.union([
  z.object({ byMinutes: z.number().int().min(1).max(7 * 24 * 60) }),
  z.object({ until: z.coerce.date() }),
]);

export type WindowState = "scheduled" | "active" | "completed" | "cancelled";
type WindowRow = typeof maintenanceWindows.$inferSelect;
export type MaintenanceWindowView = Omit<WindowRow, "localStartTime"> & {
  localStartTime: string;
  state: WindowState;
  targets: Array<{ type: "service" | "monitor"; id: string }>;
  statusPageIncidentIds: string[];
  /** On a status page as far as writes are concerned: an open post, or (while live) a saved series link. */
  published: boolean;
};

/** A live window the saved one overlaps, named for the warning shown to the person who saved it. */
export type WindowOverlap = { id: string; title: string };

export type WindowResult<T> =
  | { ok: true } & T
  | { ok: false; code: "invalid"; error: string; fieldErrors?: Record<string, string> }
  | { ok: false; code: "forbidden" | "not_found" | "conflict"; error: string }
  | { ok: false; code: "rate_limited" | "unavailable"; error: string; retryAfterSeconds: number }
| SubscriptionRequiredResult;

export function windowState(row: Pick<WindowRow, "recurrence" | "cancelledAt" | "completedAt" | "occurrenceStartsAt" | "occurrenceEndsAt">, now = new Date()): WindowState {
  if (row.cancelledAt) return "cancelled";
  if (row.completedAt) return "completed";
  if (row.occurrenceStartsAt && row.occurrenceEndsAt && row.occurrenceStartsAt <= now && row.occurrenceEndsAt > now) return "active";
  // A series between an occurrence's end and the advance tick is still live: its next occurrence is coming.
  if (row.recurrence === "once" && row.occurrenceEndsAt && row.occurrenceEndsAt <= now) return "completed";
  return "scheduled";
}

/** SQL for one state, matching windowState; the advance tick keeps stored rows close to it. */
function stateFilter(state: "active" | "scheduled" | "past", now: Date): SQL {
  const live = and(isNull(maintenanceWindows.cancelledAt), isNull(maintenanceWindows.completedAt));
  if (state === "active") return and(live, lte(maintenanceWindows.occurrenceStartsAt, now), gt(maintenanceWindows.occurrenceEndsAt, now))!;
  const once = eq(maintenanceWindows.recurrence, "once");
  if (state === "scheduled") return and(live, or(gt(maintenanceWindows.occurrenceStartsAt, now), and(ne(maintenanceWindows.recurrence, "once"), lte(maintenanceWindows.occurrenceEndsAt, now))))!;
  return or(isNotNull(maintenanceWindows.cancelledAt), isNotNull(maintenanceWindows.completedAt), and(once, lte(maintenanceWindows.occurrenceEndsAt, now)))!;
}

const scheduleOf = (row: Pick<WindowRow, "recurrence" | "timezone" | "localStartTime" | "durationMinutes" | "startsOn" | "endsOn" | "weekdays" | "monthDay">): WindowSchedule => ({
  recurrence: row.recurrence,
  timezone: row.timezone,
  localStartTime: row.localStartTime.slice(0, 5),
  durationMinutes: row.durationMinutes,
  startsOn: row.startsOn,
  endsOn: row.endsOn,
  weekdays: row.weekdays,
  monthDay: row.monthDay,
});

export type WindowSource = "ui" | "api" | "cli" | "mcp";

function can(actor: StatusPageIncidentActor, resource: "monitor" | "status_page", action: string) {
  return checkPermissionWithContext(resource, action, actor);
}

async function limited(actor: StatusPageIncidentActor): Promise<WindowResult<object> | null> {
  const limit = await checkMaintenanceWriteRateLimit(actor.userId);
  if (limit.allowed) return null;
  return { ok: false, code: "rate_limited", error: "Too many maintenance changes. Try again shortly.", retryAfterSeconds: limit.resetTime ? Math.max(1, Math.ceil((limit.resetTime - Date.now()) / 1000)) : 60 };
}

async function takeNotifyAllowance(pages: { statusPageId: string }[]): Promise<WindowResult<never> | null> {
  const refused = await notifyLimitFailure(pages.map((page) => page.statusPageId));
  if (refused) return { ok: false, code: refused.limit?.unavailable ? "unavailable" : "rate_limited", error: refused.message, retryAfterSeconds: refused.limit?.retryAfter ?? 60 };
  return null;
}

function audit(actor: StatusPageIncidentActor, action: string, windowId: string, metadata: Record<string, unknown> = {}) {
  return logAuditEvent({
    userId: actor.userId,
    organizationId: actor.organizationId,
    action,
    resource: "maintenance_window",
    resourceId: windowId,
    metadata: { projectId: actor.project.id, ...metadata },
    success: true,
  });
}

/** A start this recent counts as "now": `--start now` and scripts send the current minute, which has already begun. */
const START_NOW_GRACE_MS = 5 * MINUTE;
export const PAST_START = "The start must be in the future.";
const MOVED_WHILE_RUNNING = "This window is in progress. End it before changing its schedule.";

/** A one-off whose start has passed would mute alerts, and post to status pages, from a time nobody chose. */
export function startsInPast(recurrence: WindowSchedule["recurrence"], occurrence: Occurrence | null, now: Date) {
  return recurrence === "once" && (!occurrence || occurrence.startsAt.getTime() < now.getTime() - START_NOW_GRACE_MS);
}

/** Targets must be services or monitors of the window's project. */
const NOTHING_PICKED = { ok: false, code: "invalid", error: "Pick at least one service or monitor in this project" } as const;
const UNKNOWN_TARGET = { ok: false, code: "not_found", error: "A selected service or monitor was not found in this project" } as const;

/** Why IDs do not fit the scope, if so. Dropping them would leave a window that covers more, or less, than was asked for. */
export function scopeTargetsError(scope: WindowRow["scope"], targets: { serviceIds: string[]; monitorIds: string[] }): string | null {
  if ((scope === "services" || targets.serviceIds.length === 0) && (scope === "monitors" || targets.monitorIds.length === 0)) return null;
  return scope === "project"
    ? 'A window with scope "project" covers every monitor. To limit it, set scope to "services" or "monitors".'
    : `A window with scope "${scope}" takes only ${scope === "services" ? "service" : "monitor"} IDs.`;
}

async function resolveTargets(actor: StatusPageIncidentActor, scope: WindowRow["scope"], targets: z.output<typeof targetsSchema>) {
  const error = scopeTargetsError(scope, targets);
  if (error) return { ok: false, code: "invalid", error, fieldErrors: { targets: error } } as const;
  if (scope === "project") return [];
  const ids = scope === "services" ? { serviceIds: targets.serviceIds, monitorIds: [] } : { serviceIds: [], monitorIds: targets.monitorIds };
  if (ids.serviceIds.length + ids.monitorIds.length === 0) return NOTHING_PICKED;
  return await resolveIncidentResources(db, { organizationId: actor.organizationId, projectId: actor.project.id }, ids) ?? UNKNOWN_TARGET;
}

function scopedWindow(actor: StatusPageIncidentActor, id: string) {
  return and(eq(maintenanceWindows.id, id), eq(maintenanceWindows.organizationId, actor.organizationId), eq(maintenanceWindows.projectId, actor.project.id));
}

async function toViews(rows: WindowRow[], now = new Date()): Promise<MaintenanceWindowView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [targets, pages, links] = await Promise.all([
    db.select({ windowId: maintenanceWindowTargets.windowId, type: maintenanceWindowTargets.targetType, id: maintenanceWindowTargets.targetId })
      .from(maintenanceWindowTargets).where(inArray(maintenanceWindowTargets.windowId, ids)),
    // A series posts every occurrence: only its open posts are listed, so the response does not grow for ever.
    db.select({ windowId: statusPageIncidents.maintenanceWindowId, id: statusPageIncidents.id, status: statusPageIncidents.status })
      .from(statusPageIncidents).where(and(
        inArray(statusPageIncidents.maintenanceWindowId, ids),
        or(ne(statusPageIncidents.status, "resolved"), inArray(statusPageIncidents.maintenanceWindowId, rows.filter((row) => row.recurrence === "once").map((row) => row.id))),
      )),
    db.select({ windowId: maintenanceWindowStatusPages.windowId }).from(maintenanceWindowStatusPages).where(inArray(maintenanceWindowStatusPages.windowId, ids)),
  ]);
  return rows.map((row) => ({
    ...row,
    localStartTime: row.localStartTime.slice(0, 5),
    state: windowState(row, now),
    targets: targets.filter((t) => t.windowId === row.id).map(({ type, id }) => ({ type, id })),
    statusPageIncidentIds: pages.filter((p) => p.windowId === row.id).map((p) => p.id),
    // Same rule as loadForWrite: a series link counts only while the window is live.
    published: pages.some((p) => p.windowId === row.id && p.status !== "resolved")
      || (links.some((l) => l.windowId === row.id) && !["completed", "cancelled"].includes(windowState(row, now))),
  }));
}

const targetKey = (target: { type: string; id: string }) => `${target.type}:${target.id}`;

type OverlapCandidate = {
  scope: string;
  targets: Array<{ type: "service" | "monitor"; id: string }>;
  /** The stored schedule, so a duplicate series is told apart from one that only shares its next occurrence. */
  schedule: WindowSchedule;
  occurrence: Occurrence;
  /** Status pages a new window will post to; an edited window keeps its pages. */
  statusPageIds?: string[];
};

const sameTargetSet = (rowTargets: Array<{ type: string; id: string }>, candidateTargets: Set<string>, candidateCount: number) =>
  rowTargets.length === candidateCount && rowTargets.every((target) => candidateTargets.has(targetKey(target)));

/** Weekdays by set, so [1, 4] and [4, 1] are the same weekly schedule. */
function sameDays(a: number[] | null | undefined, b: number[] | null | undefined) {
  const left = [...new Set(a ?? [])].sort();
  const right = [...new Set(b ?? [])].sort();
  return left.length === right.length && left.every((day, index) => day === right[index]);
}

/**
 * The same targets and, for a series, the same stored schedule (recurrence, timezone, local start, duration,
 * dates, weekday set, month day). One-off windows match on their occurrence start and duration instead.
 */
function isIdentical(row: WindowRow, rowTargets: Array<{ type: string; id: string }>, candidate: OverlapCandidate, candidateTargets: Set<string>) {
  // A monitors window whose last target was deleted has no targets, like a project window, yet covers nothing.
  if (row.scope !== candidate.scope) return false;
  if (!sameTargetSet(rowTargets, candidateTargets, candidate.targets.length)) return false;
  if (row.recurrence === "once" || candidate.schedule.recurrence === "once") {
    return row.recurrence === "once" && candidate.schedule.recurrence === "once"
      && row.occurrenceStartsAt?.getTime() === candidate.occurrence.startsAt.getTime()
      && row.durationMinutes === candidate.schedule.durationMinutes;
  }
  const stored = scheduleOf(row);
  return stored.recurrence === candidate.schedule.recurrence
    && stored.timezone === candidate.schedule.timezone
    && stored.localStartTime === candidate.schedule.localStartTime
    && stored.durationMinutes === candidate.schedule.durationMinutes
    && stored.startsOn === candidate.schedule.startsOn
    && (stored.endsOn ?? null) === (candidate.schedule.endsOn ?? null)
    && sameDays(stored.weekdays, candidate.schedule.weekdays)
    && (stored.monthDay ?? null) === (candidate.schedule.monthDay ?? null);
}

/**
 * Live windows that share at least one target with the candidate and whose stored current or next occurrence
 * intersects it; recurring windows are compared on that occurrence only. A project window covers every monitor,
 * so it shares a target with every window in the project.
 */
async function findOverlaps(
  executor: Pick<typeof db, "select">,
  projectId: string,
  candidate: OverlapCandidate,
  excludeId?: string,
): Promise<{ overlaps: WindowOverlap[]; identical: boolean }> {
  const rows = await executor.select().from(maintenanceWindows).where(and(
    eq(maintenanceWindows.projectId, projectId),
    isNull(maintenanceWindows.cancelledAt),
    isNull(maintenanceWindows.completedAt),
    lt(maintenanceWindows.occurrenceStartsAt, candidate.occurrence.endsAt),
    gt(maintenanceWindows.occurrenceEndsAt, candidate.occurrence.startsAt),
    ...(excludeId ? [ne(maintenanceWindows.id, excludeId)] : []),
  ));
  if (rows.length === 0) return { overlaps: [], identical: false };
  const targets = await executor.select({ windowId: maintenanceWindowTargets.windowId, type: maintenanceWindowTargets.targetType, id: maintenanceWindowTargets.targetId })
    .from(maintenanceWindowTargets).where(inArray(maintenanceWindowTargets.windowId, rows.map((row) => row.id)));
  // Open status-page posts: a window that also posts to a page the other is not on is not a duplicate.
  const posts = await executor.select({ windowId: statusPageIncidents.maintenanceWindowId, pageId: statusPageIncidents.statusPageId })
    .from(statusPageIncidents).where(and(
      inArray(statusPageIncidents.maintenanceWindowId, [...rows.map((row) => row.id), ...(excludeId ? [excludeId] : [])]),
      sql`${statusPageIncidents.status} <> 'resolved'`,
    ));
  // The pages of a series count without an open post too: between occurrences, or when its first post never happened.
  const seriesPages = await executor.select({ windowId: maintenanceWindowStatusPages.windowId, pageId: maintenanceWindowStatusPages.statusPageId })
    .from(maintenanceWindowStatusPages).where(inArray(maintenanceWindowStatusPages.windowId, [...rows.map((row) => row.id), ...(excludeId ? [excludeId] : [])]));
  const candidatePages = candidate.statusPageIds ?? [...posts, ...seriesPages].filter((post) => post.windowId === excludeId).map((post) => post.pageId);
  const candidateTargets = new Set(candidate.targets.map(targetKey));
  const overlaps: WindowOverlap[] = [];
  let identical = false;
  for (const row of rows) {
    const rowTargets = targets.filter((target) => target.windowId === row.id);
    if (candidate.scope !== "project" && row.scope !== "project" && !rowTargets.some((target) => candidateTargets.has(targetKey(target)))) continue;
    overlaps.push({ id: row.id, title: row.title });
    const rowPages = new Set([...posts, ...seriesPages].filter((post) => post.windowId === row.id).map((post) => post.pageId));
    if (isIdentical(row, rowTargets, candidate, candidateTargets) && candidatePages.every((page) => rowPages.has(page))) identical = true;
  }
  return { overlaps, identical };
}

export async function listMaintenanceWindows(
  actor: StatusPageIncidentActor,
  filters: { state?: "active" | "scheduled" | "past"; monitorId?: string; serviceId?: string } = {},
): Promise<WindowResult<{ windows: MaintenanceWindowView[] }>> {
  if (!can(actor, "monitor", "view")) return { ok: false, code: "forbidden", error: "Insufficient permissions to view maintenance windows" };
  const now = new Date();
  const where = [eq(maintenanceWindows.organizationId, actor.organizationId), eq(maintenanceWindows.projectId, actor.project.id)];
  if (filters.state) where.push(stateFilter(filters.state, now));
  const past = stateFilter("past", now);
  if (filters.monitorId) {
    // Windows that cover the monitor: project scope, the monitor itself, a service it is mapped to, or a status-page component.
    where.push(sql`(${maintenanceWindows.scope} = 'project' OR EXISTS (
      SELECT 1 FROM maintenance_window_targets t WHERE t.window_id = ${maintenanceWindows.id} AND (
        (t.target_type = 'monitor' AND t.target_id = ${filters.monitorId}::uuid)
        OR (t.target_type = 'service' AND EXISTS (SELECT 1 FROM sre_service_resources r WHERE r.service_id = t.target_id AND r.resource_type = 'monitor' AND r.resource_id = ${filters.monitorId}::uuid))
      ))
      -- Its live status-page post also mutes the monitors behind the post's components.
      OR EXISTS (SELECT 1 FROM incidents i
        JOIN incident_components ic ON ic.incident_id = i.id
        JOIN status_page_component_monitors scm ON scm.component_id = ic.component_id
        WHERE i.maintenance_window_id = ${maintenanceWindows.id} AND i.status <> 'resolved' AND scm.monitor_id = ${filters.monitorId}::uuid))`);
  }
  if (filters.serviceId) {
    // Windows that cover the service: project scope, the service itself, or a monitor mapped to it.
    where.push(sql`(${maintenanceWindows.scope} = 'project' OR EXISTS (
      SELECT 1 FROM maintenance_window_targets t WHERE t.window_id = ${maintenanceWindows.id} AND (
        (t.target_type = 'service' AND t.target_id = ${filters.serviceId}::uuid)
        OR (t.target_type = 'monitor' AND EXISTS (SELECT 1 FROM sre_service_resources r WHERE r.service_id = ${filters.serviceId}::uuid AND r.resource_type = 'monitor' AND r.resource_id = t.target_id))
      )))`);
  }
  const rows = await db.select().from(maintenanceWindows).where(and(...where))
    // One order for every filter: live windows first (so a long history never hides them behind the 200-row limit),
    // soonest start first; then past windows, most recently ended first (a cancelled one ended when it was cancelled).
    .orderBy(sql`coalesce((${past}), false) ASC`, sql`CASE WHEN ${past} THEN NULL ELSE ${maintenanceWindows.occurrenceStartsAt} END ASC`, sql`least(${maintenanceWindows.occurrenceEndsAt}, ${maintenanceWindows.cancelledAt}) DESC NULLS LAST`)
    .limit(200);
  return { ok: true, windows: await toViews(rows, now) };
}

export async function getMaintenanceWindow(actor: StatusPageIncidentActor, id: string): Promise<WindowResult<{ window: MaintenanceWindowView }>> {
  if (!can(actor, "monitor", "view")) return { ok: false, code: "forbidden", error: "Insufficient permissions to view maintenance windows" };
  const [row] = await db.select().from(maintenanceWindows).where(scopedWindow(actor, id)).limit(1);
  if (!row) return { ok: false, code: "not_found", error: "Maintenance window not found" };
  return { ok: true, window: (await toViews([row]))[0]! };
}

export async function createMaintenanceWindow(
  actor: StatusPageIncidentActor,
  input: z.input<typeof windowInputSchema>,
  source: WindowSource,
): Promise<WindowResult<{ window: MaintenanceWindowView; warning?: "status_page_failed"; overlapsWith?: WindowOverlap[] }>> {
  const parsed = windowInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid", error: parsed.error.issues[0]?.message ?? "Invalid maintenance window" };
  const data = parsed.data;
  if (!can(actor, "monitor", "update") || (data.statusPages.length > 0 && !can(actor, "status_page", "update"))) {
    return { ok: false, code: "forbidden", error: "Insufficient permissions to schedule maintenance" };
  }
  const lapsed = await lapsedWriteBlock(actor.organizationId);
  if (lapsed) return lapsed;
  const schedule: WindowSchedule = { ...data, weekdays: data.recurrence === "weekly" ? data.weekdays : null, monthDay: data.recurrence === "monthly" ? data.monthDay : null };
  const fieldErrors = validateSchedule(schedule);
  if (Object.keys(fieldErrors).length) return { ok: false, code: "invalid", error: Object.values(fieldErrors)[0]!, fieldErrors };
  const now = new Date();
  const occurrence = occurrenceAtOrAfter(schedule, now);
  if (startsInPast(schedule.recurrence, occurrence, now)) return { ok: false, code: "invalid", error: PAST_START, fieldErrors: { startsOn: PAST_START } };
  if (!occurrence) return { ok: false, code: "invalid", error: "This schedule has no occurrence in the future" };
  const rateLimited = await limited(actor);
  if (rateLimited) return rateLimited as WindowResult<never>;

  const targets = await resolveTargets(actor, data.scope, data.targets);
  if (!Array.isArray(targets)) return targets;
  for (const page of data.statusPages) {
    const error = await findStatusPageTargetError({ organizationId: actor.organizationId, projectId: actor.project.id }, page.statusPageId, page.componentIds);
    if (error) return { ok: false, code: "not_found", error };
  }

  const created = await db.transaction(async (tx): Promise<{ window: WindowRow; overlaps: WindowOverlap[] } | { error: "capped" | "identical" } | { refused: WindowResult<never> }> => {
    // Serialises creates per project so the cap holds.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`maintenance:${actor.project.id}`}))`);
    const [live] = await tx.select({ n: count() }).from(maintenanceWindows).where(and(
      eq(maintenanceWindows.projectId, actor.project.id), isNull(maintenanceWindows.cancelledAt), isNull(maintenanceWindows.completedAt),
    ));
    if (Number(live?.n ?? 0) >= MAX_LIVE_WINDOWS) return { error: "capped" };
    const { overlaps, identical } = await findOverlaps(tx, actor.project.id, { scope: data.scope, targets, schedule, occurrence, statusPageIds: data.statusPages.map((page) => page.statusPageId) });
    if (identical) return { error: "identical" };
    // Taken after the checks, so a request refused as a conflict costs nothing, and before any write, so a refusal never leaves a window without its post.
    const refused = data.notifySubscribers ? await takeNotifyAllowance(data.statusPages) : null;
    if (refused) return { refused };
    const [row] = await tx.insert(maintenanceWindows).values({
      organizationId: actor.organizationId,
      projectId: actor.project.id,
      title: data.title,
      description: data.description || null,
      scope: data.scope,
      recurrence: data.recurrence,
      timezone: data.timezone,
      localStartTime: data.localStartTime,
      durationMinutes: data.durationMinutes,
      startsOn: data.startsOn,
      endsOn: data.endsOn ?? null,
      weekdays: schedule.weekdays ?? null,
      monthDay: schedule.monthDay ?? null,
      occurrenceStartsAt: occurrence.startsAt,
      occurrenceEndsAt: occurrence.endsAt,
      createdByUserId: actor.userId,
    }).returning();
    if (targets.length) {
      await tx.insert(maintenanceWindowTargets).values(targets.map((target) => ({ windowId: row!.id, targetType: target.type, targetId: target.id })));
    }
    // A series is posted per occurrence by the tick. Saved with the window, so an app that stops below leaves every
    // occurrence to it, the first one included.
    if (data.statusPages.length > 0 && data.recurrence !== "once") {
      await tx.insert(maintenanceWindowStatusPages).values(data.statusPages.map((page) => ({
        windowId: row!.id, statusPageId: page.statusPageId, componentIds: page.componentIds, notifySubscribers: data.notifySubscribers,
      })));
    }
    return { window: row!, overlaps };
  });
  if ("refused" in created) return created.refused;
  if ("error" in created) {
    return {
      ok: false,
      code: "conflict",
      error: created.error === "identical" ? "An identical maintenance window already exists" : `A project can have at most ${MAX_LIVE_WINDOWS} upcoming or active windows`,
    };
  }

  // Published after the window exists; a failed post keeps the window (it mutes alerts either way).
  let warning: "status_page_failed" | undefined;
  // The first occurrence of a series is posted as the tick would, so an edit, a cancel or the tick itself meanwhile is safe.
  // A post that failed is retried by the tick while the start is still ahead.
  if (data.statusPages.length > 0 && data.recurrence !== "once" && !(await publishSeries(created.window.id))) warning = "status_page_failed";
  for (const page of data.recurrence === "once" ? data.statusPages : []) {
    const posted = await createStatusPageIncident(actor, {
      statusPageId: page.statusPageId,
      name: data.title.slice(0, 255),
      status: "scheduled",
      scheduledFor: occurrence.startsAt,
      scheduledUntil: occurrence.endsAt,
      impact: "minor",
      body: data.description || undefined,
      affectedComponentIds: page.componentIds,
      componentStatus: "under_maintenance",
      deliverNotifications: data.notifySubscribers,
      // Taken above, before the window was written.
    }, { skipNotifyLimit: true }).catch((error: unknown) => {
      logger.error({ error, windowId: created.window.id }, "Posting a maintenance window to a status page failed");
      return { success: false as const, message: "failed" };
    });
    if (!posted.success) {
      warning = "status_page_failed";
      continue;
    }
    const linked = await db.transaction((tx) => linkStatusPagePost(tx, created.window.id, posted.incident.id, occurrence));
    if (!linked) warning = "status_page_failed";
  }
  await audit(actor, "maintenance_window_created", created.window.id, { source, scope: data.scope, recurrence: data.recurrence, targets: targets.length, statusPages: data.statusPages.length });
  // Re-read: linking a post advances the version, and the response must carry the stored one.
  const [stored] = data.statusPages.length ? await db.select().from(maintenanceWindows).where(eq(maintenanceWindows.id, created.window.id)).limit(1) : [created.window];
  return { ok: true, window: (await toViews([stored ?? created.window]))[0]!, ...(created.overlaps.length ? { overlapsWith: created.overlaps } : {}), ...(warning ? { warning } : {}) };
}

async function loadForWrite(actor: StatusPageIncidentActor, id: string, permission: "update" | "delete", source: WindowSource) {
  if (!z.string().guid().safeParse(id).success) return { error: { ok: false as const, code: "invalid" as const, error: "Invalid maintenance window" } };
  if (!can(actor, "monitor", permission)) return { error: { ok: false as const, code: "forbidden" as const, error: "Insufficient permissions to change maintenance windows" } };
  const rateLimited = await limited(actor);
  if (rateLimited) return { error: rateLimited as WindowResult<never> };
  const [row] = await db.select().from(maintenanceWindows).where(scopedWindow(actor, id)).limit(1);
  if (!row) return { error: { ok: false as const, code: "not_found" as const, error: "Maintenance window not found" } };
  // A change to a window that is still on a status page also changes that public post.
  const [onStatusPage] = await db.select({ id: statusPageIncidents.id }).from(statusPageIncidents)
    .where(and(eq(statusPageIncidents.maintenanceWindowId, row.id), sql`${statusPageIncidents.status} <> 'resolved'`)).limit(1);
  // A published series is on a status page between occurrences too, when no post is open.
  const state = windowState(row);
  const over = ["completed", "cancelled"].includes(state);
  const [published] = onStatusPage ? [onStatusPage] : over ? [] : await db.select({ id: maintenanceWindowStatusPages.id }).from(maintenanceWindowStatusPages)
    .where(eq(maintenanceWindowStatusPages.windowId, row.id)).limit(1);
  if (published) {
    // A window that is over can be deleted: the delete closes its leftover post (SC-461). A scheduled one is cancelled first.
    // An active one-off can only be ended, so do not tell the user to cancel it.
    if (permission === "delete" && !over) return { error: { ok: false as const, code: "conflict" as const, error: state === "active" ? "End the window before deleting it" : "This window is on a status page. Cancel it first." } };
    if (source === "mcp") return { error: { ok: false as const, code: "conflict" as const, error: "This window is on a status page. Change it in Supercheck, not through MCP." } };
    if (!can(actor, "status_page", "update")) return { error: { ok: false as const, code: "forbidden" as const, error: "Insufficient permissions to change the status page post" } };
  }
  return { row, onStatusPage: Boolean(published) };
}

const ADVANCE_GRACE_MS = 10 * MINUTE;

/**
 * The occurrence at or after `from` that starts after `ran`, the start of an occurrence that already began. An
 * edited schedule (say, a longer duration) never brings back an occurrence that already ran or was ended.
 */
function nextOccurrence(schedule: WindowSchedule, from: Date, ran: Date | null): Occurrence | null {
  let next = occurrenceAtOrAfter(schedule, from);
  while (next && ran && next.startsAt <= ran) next = occurrenceAtOrAfter(schedule, next.endsAt);
  return next;
}

/**
 * The row is still live and unchanged since it was read: every write bumps updated_at, so a concurrent tick,
 * edit or delete makes this match nothing. Compared at millisecond precision, the precision the row was read at.
 */
function unchanged(row: WindowRow) {
  return and(
    eq(maintenanceWindows.id, row.id),
    isNull(maintenanceWindows.cancelledAt),
    isNull(maintenanceWindows.completedAt),
    sql`date_trunc('milliseconds', ${maintenanceWindows.updatedAt}) = ${row.updatedAt.toISOString()}::timestamptz`,
  );
}

/**
 * The new version for any write to a window: strictly later than the stored one even within the same
 * millisecond, so the updated_at guard in unchanged() always rejects a read taken before the write.
 */
export const nextVersion = sql`greatest(now(), date_trunc('milliseconds', ${maintenanceWindows.updatedAt}) + interval '1 millisecond')`;

/**
 * Links a just-created status-page post to its window, under the window's row lock. Someone may have cancelled,
 * ended or rescheduled the window while the post was being created: then the stale post is taken down instead.
 * Linking is a change to the window: a request that read it before (and checked it was not on a status page,
 * as MCP does) fails its updated_at guard instead of touching the public post. Returns whether it linked.
 */
export async function linkStatusPagePost(
  tx: Pick<typeof db, "select" | "update">,
  windowId: string,
  incidentId: string,
  occurrence: Occurrence,
): Promise<boolean> {
  const [live] = await tx.select({ id: maintenanceWindows.id }).from(maintenanceWindows).where(and(
    eq(maintenanceWindows.id, windowId),
    isNull(maintenanceWindows.cancelledAt),
    isNull(maintenanceWindows.completedAt),
    eq(maintenanceWindows.occurrenceStartsAt, occurrence.startsAt),
    eq(maintenanceWindows.occurrenceEndsAt, occurrence.endsAt),
  )).for("update");
  const now = new Date();
  await tx.update(statusPageIncidents)
    .set(live ? { maintenanceWindowId: windowId, ...maintenanceReminderFields } : { maintenanceWindowId: windowId, status: "resolved", resolvedAt: now, updatedAt: now })
    .where(eq(statusPageIncidents.id, incidentId));
  if (live) await tx.update(maintenanceWindows).set({ updatedAt: nextVersion }).where(eq(maintenanceWindows.id, windowId));
  return Boolean(live);
}

class PostGoneError extends Error {}
class NotifyRefusedError extends Error {
  constructor(readonly result: WindowResult<never>) {
    super("Subscriber notification refused");
  }
}
const CHANGED = { ok: false as const, code: "conflict" as const, error: "The window changed meanwhile. Reload and try again." };

/** Moves linked scheduled status-page incidents to a new end; the status-page reconciler completes them with their notices. */
async function moveLinkedEnd(tx: Pick<typeof db, "update">, windowId: string, until: Date) {
  await tx.update(statusPageIncidents)
    .set({ scheduledUntil: until, updatedAt: new Date() })
    .where(and(eq(statusPageIncidents.maintenanceWindowId, windowId), sql`${statusPageIncidents.status} <> 'resolved'`));
}

export async function updateMaintenanceWindow(
  actor: StatusPageIncidentActor,
  id: string,
  input: z.input<typeof windowUpdateSchema>,
  source: WindowSource = "api",
): Promise<WindowResult<{ window: MaintenanceWindowView; overlapsWith?: WindowOverlap[] }>> {
  const parsed = windowUpdateSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid", error: parsed.error.issues[0]?.message ?? "Invalid maintenance window" };
  const loaded = await loadForWrite(actor, id, "update", source);
  if ("error" in loaded) return loaded.error!;
  const lapsed = await lapsedWriteBlock(actor.organizationId);
  if (lapsed) return lapsed;
  const { row } = loaded;
  const now = new Date();
  const state = windowState(row, now);
  if (state === "completed" || state === "cancelled") return { ok: false, code: "conflict", error: "This window is over and cannot be edited" };
  const data = parsed.data;
  // Fields that cannot be edited are ignored, but a body with nothing to change is a mistake.
  if (Object.values(data).every((value) => value === undefined)) return { ok: false, code: "invalid", error: `Nothing to update. Send at least one of: ${Object.keys(windowUpdateSchema.shape).join(", ")}` };
  const stored = scheduleOf(row);
  // The dashboard sends the whole schedule with every save, so only a field that differs is an edit of it.
  const scheduleEdit = (Object.keys(scheduleFields) as (keyof WindowSchedule)[])
    .some((key) => data[key] !== undefined && JSON.stringify(data[key] ?? null) !== JSON.stringify(stored[key] ?? null));
  if (state === "active" && row.recurrence === "once" && scheduleEdit) return { ok: false, code: "conflict", error: "This window is in progress. End or extend it instead of changing its schedule." };
  const merged: WindowSchedule = { ...stored, ...Object.fromEntries(Object.entries(data).filter(([key, value]) => key in scheduleFields && value !== undefined)) };
  // Days sent for a schedule that does not use them would be dropped silently, so refuse them.
  if (data.weekdays != null && merged.recurrence !== "weekly") return { ok: false, code: "invalid", error: "weekdays need a weekly recurrence", fieldErrors: { weekdays: "weekdays need a weekly recurrence" } };
  if (data.monthDay != null && merged.recurrence !== "monthly") return { ok: false, code: "invalid", error: "monthDay needs a monthly recurrence", fieldErrors: { monthDay: "monthDay needs a monthly recurrence" } };
  merged.weekdays = merged.recurrence === "weekly" ? merged.weekdays : null;
  merged.monthDay = merged.recurrence === "monthly" ? merged.monthDay : null;
  const fieldErrors = validateSchedule(merged);
  if (Object.keys(fieldErrors).length) return { ok: false, code: "invalid", error: Object.values(fieldErrors)[0]!, fieldErrors };
  if (data.notifySubscribers !== undefined && !loaded.onStatusPage) return { ok: false, code: "invalid", error: "notifySubscribers applies only to a window on a status page", fieldErrors: { notifySubscribers: "This window is not on a status page" } };
  if (merged.recurrence !== row.recurrence && loaded.onStatusPage) return { ok: false, code: "invalid", error: "A window on a status page keeps its repeat setting. Cancel it and schedule a new one." };
  const scope = data.scope ?? row.scope;
  const targets = data.targets || data.scope ? await resolveTargets(actor, scope, data.targets ?? { serviceIds: [], monitorIds: [] }) : undefined;
  if (targets && !Array.isArray(targets)) return targets;
  const windowTargets = targets ?? await db.select({ type: maintenanceWindowTargets.targetType, id: maintenanceWindowTargets.targetId })
    .from(maintenanceWindowTargets).where(eq(maintenanceWindowTargets.windowId, row.id));

  // Edits apply to future occurrences only: an active occurrence keeps its times, and a window that is not running
  // takes one that has begun only if it began just now ("start now"). Without a schedule change the stored one stays:
  // the scheduler moves it on, also to a repeat that has begun by now.
  let occurrence: Occurrence | null = row.occurrenceStartsAt && row.occurrenceEndsAt && (state === "active" || !scheduleEdit)
    ? { startsAt: row.occurrenceStartsAt, endsAt: row.occurrenceEndsAt }
    : nextOccurrence(merged, now, new Date(now.getTime() - START_NOW_GRACE_MS - 1));
  // That start falls inside an occurrence the schedule already had and the window is not running: it was ended, so it stays over.
  const had = state !== "active" && scheduleEdit && occurrence && occurrence.startsAt <= now ? occurrenceAtOrAfter(stored, occurrence.startsAt) : null;
  if (had && had.startsAt <= occurrence!.startsAt) occurrence = nextOccurrence(merged, now, now);
  // The running occurrence keeps its times. A start moved past it would be lost for a one-off, and for a series that
  // starts again before this one ends, ending the window would leave its alerts muted.
  if (state === "active" && scheduleEdit) {
    const later = nextOccurrence(merged, row.occurrenceStartsAt!, row.occurrenceStartsAt);
    const startMoved = merged.startsOn !== stored.startsOn || merged.localStartTime !== stored.localStartTime || merged.timezone !== stored.timezone;
    // A one-off dated before the running occurrence would be lost too; without a new start, "once" only stops the repeats.
    const oneOffMoved = merged.recurrence === "once" && startMoved
      && occurrenceAtOrAfter(merged, new Date(0))?.startsAt.getTime() !== row.occurrenceStartsAt!.getTime();
    if (oneOffMoved || (later && (merged.recurrence === "once" || later.startsAt.getTime() < row.occurrenceEndsAt!.getTime() + ADVANCE_GRACE_MS))) {
      return { ok: false, code: "invalid", error: MOVED_WHILE_RUNNING, fieldErrors: { startsOn: MOVED_WHILE_RUNNING } };
    }
  }
  if (state !== "active" && startsInPast(merged.recurrence, occurrence, now)) return { ok: false, code: "invalid", error: PAST_START, fieldErrors: { startsOn: PAST_START } };
  if (!occurrence) return { ok: false, code: "invalid", error: "This schedule has no occurrence in the future" };
  // A title or notify-only edit cannot duplicate or overlap anything: it changes neither times nor coverage.
  const checked = scheduleEdit || data.scope !== undefined || data.targets !== undefined;
  let identical = false;
  let overlapsWith: WindowOverlap[] = [];
  let updated: typeof maintenanceWindows.$inferSelect | undefined;
  try {
    [updated] = await db.transaction(async (tx) => {
    // The same per-project lock create takes, so a duplicate cannot slip in beside a create.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`maintenance:${actor.project.id}`}))`);
    if (checked) {
      const found = await findOverlaps(tx, actor.project.id, { scope, targets: windowTargets, schedule: merged, occurrence }, row.id);
      overlapsWith = found.overlaps;
      if (found.identical) {
        identical = true;
        return [];
      }
    }
    const [claimed] = await tx.update(maintenanceWindows).set({ updatedAt: nextVersion }).where(unchanged(row)).returning({ id: maintenanceWindows.id });
    if (!claimed) return [];
    // Turning notices on counts like creating with them on. That one unit covers the window's later start, end and cancel notices.
    // Taken once this edit is known to apply; a refusal rolls it back.
    if (data.notifySubscribers) {
      // Locked first, so an update that turns a post's notices off meanwhile cannot make this one free. Resolved posts
      // too: one reopened between this count and the write below would get its notices uncounted.
      await tx.select({ id: statusPageIncidents.id }).from(statusPageIncidents)
        .where(eq(statusPageIncidents.maintenanceWindowId, row.id))
        .orderBy(statusPageIncidents.id).for("update");
      const pages = await tx.select({ statusPageId: statusPageIncidents.statusPageId }).from(statusPageIncidents)
        .where(and(eq(statusPageIncidents.maintenanceWindowId, row.id), sql`${statusPageIncidents.status} <> 'resolved'`, sql`${statusPageIncidents.deliverNotifications} is not true`))
        .union(tx.select({ statusPageId: maintenanceWindowStatusPages.statusPageId }).from(maintenanceWindowStatusPages)
          .where(and(eq(maintenanceWindowStatusPages.windowId, row.id), eq(maintenanceWindowStatusPages.notifySubscribers, false))));
      const refused = await takeNotifyAllowance(pages);
      if (refused) throw new NotifyRefusedError(refused);
    }
    if (targets !== undefined) {
      await tx.delete(maintenanceWindowTargets).where(eq(maintenanceWindowTargets.windowId, row.id));
      if (targets.length) await tx.insert(maintenanceWindowTargets).values(targets.map((t) => ({ windowId: row.id, targetType: t.type, targetId: t.id })));
    }
    // Only a moved occurrence touches the post: reminders read its updatedAt as "the schedule changed".
    const moved = row.occurrenceStartsAt?.getTime() !== occurrence.startsAt.getTime() || row.occurrenceEndsAt?.getTime() !== occurrence.endsAt.getTime();
    if (state !== "active" && moved) {
      await tx.update(statusPageIncidents).set({ scheduledFor: occurrence.startsAt, scheduledUntil: occurrence.endsAt, updatedAt: now })
        .where(and(eq(statusPageIncidents.maintenanceWindowId, row.id), eq(statusPageIncidents.status, "scheduled")));
      // The same upcoming occurrence at a new time: pages it was posted to are not posted to again, even if the post is gone.
      if (row.occurrenceStartsAt && row.occurrenceStartsAt > now) {
        await tx.update(maintenanceWindowStatusPages).set({ postedOccurrenceStartsAt: occurrence.startsAt })
          .where(and(eq(maintenanceWindowStatusPages.windowId, row.id), eq(maintenanceWindowStatusPages.postedOccurrenceStartsAt, row.occurrenceStartsAt)));
      }
    }
    if (data.title !== undefined || data.description !== undefined) {
      // The public post copies the window's text at creation; keep an unresolved one in step with edits.
      await tx.update(statusPageIncidents).set({
        ...(data.title !== undefined ? { name: data.title.slice(0, 255) } : {}),
        ...(data.description !== undefined ? { body: data.description || null } : {}),
        // No updatedAt bump: reminders treat it as "the schedule changed", and a text edit must not drop one.
      }).where(and(eq(statusPageIncidents.maintenanceWindowId, row.id), sql`${statusPageIncidents.status} <> 'resolved'`));
      // The public page renders the first update's body, not the post's, so rewrite that too.
      const title = (data.title ?? row.title).slice(0, 255);
      const description = data.description !== undefined ? data.description : row.description;
      const oldSystemBodies = postCreatedBodies(row.title.slice(0, 255));
      const posts = await tx.select({ id: statusPageIncidents.id, language: statusPages.language }).from(statusPageIncidents)
        .innerJoin(statusPages, eq(statusPages.id, statusPageIncidents.statusPageId))
        .where(and(eq(statusPageIncidents.maintenanceWindowId, row.id), sql`${statusPageIncidents.status} <> 'resolved'`));
      for (const post of posts) {
        const [first] = await tx.select({ id: incidentUpdates.id, body: incidentUpdates.body }).from(incidentUpdates)
          .where(eq(incidentUpdates.incidentId, post.id)).orderBy(incidentUpdates.createdAt, incidentUpdates.id).limit(1);
        if (!first) continue;
        // Only an untouched first update is ours to rewrite; keep the language its system message was written in.
        const wroteBody = Boolean(row.description) && first.body === row.description;
        const language = oldSystemBodies.get(first.body);
        if (!wroteBody && !language) continue;
        await tx.update(incidentUpdates).set({
          body: description || postCreatedBody(language ?? post.language, title, true),
          updatedAt: now,
        }).where(eq(incidentUpdates.id, first.id));
      }
    }
    if (data.notifySubscribers !== undefined) {
      const saved = await tx.update(maintenanceWindowStatusPages).set({ notifySubscribers: data.notifySubscribers }).where(eq(maintenanceWindowStatusPages.windowId, row.id)).returning({ id: maintenanceWindowStatusPages.id });
      const notified = await tx.update(statusPageIncidents).set({ ...maintenanceNotificationFields(data.notifySubscribers), updatedAt: now })
        .where(and(eq(statusPageIncidents.maintenanceWindowId, row.id), sql`${statusPageIncidents.status} <> 'resolved'`))
        .returning({ id: statusPageIncidents.id });
      // The post was resolved after the window was read: throw so the whole edit rolls back, not just this step.
      if (!notified.length && !saved.length) throw new PostGoneError();
    }
    return tx.update(maintenanceWindows).set({
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.description !== undefined ? { description: data.description || null } : {}),
      scope,
      recurrence: merged.recurrence,
      timezone: merged.timezone,
      localStartTime: merged.localStartTime,
      durationMinutes: merged.durationMinutes,
      startsOn: merged.startsOn,
      endsOn: merged.endsOn ?? null,
      weekdays: merged.weekdays ?? null,
      monthDay: merged.monthDay ?? null,
      occurrenceStartsAt: occurrence.startsAt,
      occurrenceEndsAt: occurrence.endsAt,
      updatedAt: nextVersion,
    }).where(eq(maintenanceWindows.id, row.id)).returning();
    });
  } catch (error) {
    if (error instanceof NotifyRefusedError) return error.result;
    if (error instanceof PostGoneError) return { ok: false, code: "conflict", error: "This window is no longer on a status page. Reload and try again." };
    throw error;
  }
  if (identical) return { ok: false, code: "conflict", error: "An identical maintenance window already exists" };
  if (!updated) return CHANGED;
  await audit(actor, "maintenance_window_updated", row.id, {
    source,
    changed: Object.keys(data).filter((key) => data[key as keyof typeof data] !== undefined),
    ...(targets !== undefined ? { scopeBefore: row.scope, scope, targets: targets.length } : {}),
    ...(data.notifySubscribers !== undefined ? { notifySubscribers: data.notifySubscribers } : {}),
  });
  return { ok: true, window: (await toViews([updated!]))[0]!, ...(overlapsWith.length ? { overlapsWith } : {}) };
}

/** Ends the active occurrence now: a one-off completes, a series moves to its next occurrence. */
export async function endMaintenanceWindow(actor: StatusPageIncidentActor, id: string, source: WindowSource = "api"): Promise<WindowResult<{ window: MaintenanceWindowView }>> {
  const loaded = await loadForWrite(actor, id, "update", source);
  if ("error" in loaded) return loaded.error!;
  const { row } = loaded;
  const now = new Date();
  if (windowState(row, now) !== "active") return { ok: false, code: "conflict", error: "Only an active window can be ended" };
  const next = row.recurrence === "once" ? null : nextOccurrence(scheduleOf(row), row.occurrenceEndsAt!, row.occurrenceStartsAt);
  const [updated] = await db.transaction(async (tx) => {
    const done = await tx.update(maintenanceWindows).set(
      next
        ? { occurrenceStartsAt: next.startsAt, occurrenceEndsAt: next.endsAt, updatedAt: nextVersion }
        : { occurrenceEndsAt: now, completedAt: now, updatedAt: nextVersion },
    ).where(unchanged(row)).returning();
    if (done.length) await moveLinkedEnd(tx, row.id, now);
    return done;
  });
  if (!updated) return CHANGED;
  await audit(actor, "maintenance_window_ended", row.id, { source });
  return { ok: true, window: (await toViews([updated!]))[0]! };
}

export async function extendMaintenanceWindow(
  actor: StatusPageIncidentActor,
  id: string,
  input: z.input<typeof extendSchema>,
  source: WindowSource = "api",
): Promise<WindowResult<{ window: MaintenanceWindowView; overlapsWith?: WindowOverlap[] }>> {
  const parsed = extendSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid", error: "Pass byMinutes or until" };
  const loaded = await loadForWrite(actor, id, "update", source);
  if ("error" in loaded) return loaded.error!;
  const lapsed = await lapsedWriteBlock(actor.organizationId);
  if (lapsed) return lapsed;
  const { row } = loaded;
  const now = new Date();
  if (windowState(row, now) !== "active") return { ok: false, code: "conflict", error: "Only an active window can be extended" };
  const until = "until" in parsed.data ? parsed.data.until : new Date(row.occurrenceEndsAt!.getTime() + parsed.data.byMinutes * MINUTE);
  if (until <= now) return { ok: false, code: "invalid", error: "The new end must be in the future" };
  // Extending never shortens: ending early is "end", so a typo cannot resume alerts mid-maintenance.
  if (until <= row.occurrenceEndsAt!) return { ok: false, code: "invalid", error: "The new end must be after the current end" };
  if (until.getTime() - row.occurrenceStartsAt!.getTime() > 7 * 24 * 60 * MINUTE) return { ok: false, code: "invalid", error: "A window can last at most 7 days" };
  if (row.recurrence !== "once") {
    const next = nextOccurrence(scheduleOf(row), row.occurrenceEndsAt!, row.occurrenceStartsAt);
    // The advance tick picks up the next occurrence only ADVANCE_GRACE_MS after this one ends.
    if (next && until.getTime() > next.startsAt.getTime() - ADVANCE_GRACE_MS) {
      return { ok: false, code: "invalid", error: "Leave at least 10 minutes before the next occurrence starts" };
    }
  }
  const windowTargets = await db.select({ type: maintenanceWindowTargets.targetType, id: maintenanceWindowTargets.targetId })
    .from(maintenanceWindowTargets).where(eq(maintenanceWindowTargets.windowId, row.id));
  const { overlaps } = await findOverlaps(db, actor.project.id, {
    scope: row.scope, targets: windowTargets, schedule: scheduleOf(row), occurrence: { startsAt: row.occurrenceStartsAt!, endsAt: until },
  }, row.id);
  const [updated] = await db.transaction(async (tx) => {
    const done = await tx.update(maintenanceWindows).set({ occurrenceEndsAt: until, updatedAt: nextVersion }).where(unchanged(row)).returning();
    if (done.length) await moveLinkedEnd(tx, row.id, until);
    return done;
  });
  if (!updated) return CHANGED;
  await audit(actor, "maintenance_window_extended", row.id, { source, until: until.toISOString() });
  return { ok: true, window: (await toViews([updated!]))[0]!, ...(overlaps.length ? { overlapsWith: overlaps } : {}) };
}

/**
 * Cancels a scheduled one-off or the rest of a series. A published status-page maintenance has no cancelled state,
 * so it is resolved with "This maintenance was cancelled"; subscribers hear about it only if they were told at creation.
 */
export async function cancelMaintenanceWindow(actor: StatusPageIncidentActor, id: string, source: WindowSource = "api"): Promise<WindowResult<{ window: MaintenanceWindowView }>> {
  const loaded = await loadForWrite(actor, id, "update", source);
  if ("error" in loaded) return loaded.error!;
  const { row } = loaded;
  const now = new Date();
  const state = windowState(row, now);
  if (state === "completed" || state === "cancelled") return { ok: false, code: "conflict", error: "This window is already over" };
  if (state === "active" && row.recurrence === "once") return { ok: false, code: "conflict", error: "End an active window instead of cancelling it" };
  const [updated] = await db.transaction(async (tx) => {
    const [claimed] = await tx.update(maintenanceWindows).set({ updatedAt: nextVersion }).where(unchanged(row)).returning({ id: maintenanceWindows.id });
    if (!claimed) return [];
    await lockPostComponents(tx, row.id);
    await resolveLinkedPosts(tx, row.id, actor.userId, now, "maintenanceCancelledBody");
    return tx.update(maintenanceWindows).set({
      cancelledAt: now,
      // An active occurrence of a series stops now, so nothing stays muted.
      ...(state === "active" ? { occurrenceEndsAt: now } : {}),
      updatedAt: nextVersion,
    }).where(eq(maintenanceWindows.id, row.id)).returning();
  });
  if (!updated) return CHANGED;
  await audit(actor, "maintenance_window_cancelled", row.id, { source });
  return { ok: true, window: (await toViews([updated!]))[0]! };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Locks the components of a window's open posts, before the posts: the order the status page tick and manual updates use. */
const lockPostComponents = (tx: Tx, windowId: string) =>
  lockStatusPageComponents(tx, inArray(statusPageComponents.id, tx.select({ id: incidentComponents.componentId }).from(incidentComponents)
    .innerJoin(statusPageIncidents, eq(statusPageIncidents.id, incidentComponents.incidentId))
    .where(and(eq(statusPageIncidents.maintenanceWindowId, windowId), ne(statusPageIncidents.status, "resolved")))));

/**
 * Resolves a window's open status-page posts with a final update in the page's language, notifying subscribers where the post does. A post that
 * had started put its components under maintenance, so they are restored; the caller holds lockPostComponents.
 */
async function resolveLinkedPosts(tx: Tx, windowId: string, userId: string, now: Date, message: "maintenanceCancelledBody" | "maintenanceEndBody", notify = true) {
  // Locked, so the status page tick cannot start a post between this read and the update below.
  const linked = await tx.select({ id: statusPageIncidents.id, status: statusPageIncidents.status, statusPageId: statusPageIncidents.statusPageId, language: statusPages.language })
    .from(statusPageIncidents)
    .innerJoin(statusPages, eq(statusPages.id, statusPageIncidents.statusPageId))
    .where(and(eq(statusPageIncidents.maintenanceWindowId, windowId), sql`${statusPageIncidents.status} <> 'resolved'`))
    .orderBy(statusPageIncidents.id).for("update", { of: statusPageIncidents });
  for (const incident of linked) {
    // Skip a post someone else resolved meanwhile, so it gets no second update or notice.
    const [resolved] = await tx.update(statusPageIncidents).set({ status: "resolved", resolvedAt: now, updatedAt: now })
      .where(and(eq(statusPageIncidents.id, incident.id), sql`${statusPageIncidents.status} <> 'resolved'`)).returning({ deliver: statusPageIncidents.deliverNotifications });
    if (!resolved) continue;
    if (incident.status !== "scheduled") await restoreResolvedIncidentComponents(tx, incident.id, incident.statusPageId);
    // The notify choice from the row this update locked, not the earlier read.
    const deliver = notify && resolved.deliver === true;
    const [update] = await tx.insert(incidentUpdates).values({
      incidentId: incident.id,
      createdByUserId: userId,
      body: getSystemMessages(incident.language ?? "en")[message],
      status: "resolved",
      deliverNotifications: deliver,
      displayAt: now,
    }).returning();
    if (deliver) await tx.insert(statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update!.id });
  }
}

export async function deleteMaintenanceWindow(actor: StatusPageIncidentActor, id: string, source: WindowSource = "api"): Promise<WindowResult<object>> {
  const loaded = await loadForWrite(actor, id, "delete", source);
  if ("error" in loaded) return loaded.error!;
  const { row, onStatusPage } = loaded;
  const state = windowState(row);
  if (state === "active") return { ok: false, code: "conflict", error: "End the window before deleting it" };
  // Under the row lock that linking a status-page post also takes: a post linked meanwhile blocks the delete.
  const outcome = await db.transaction(async (tx) => {
    // Same row as read (any state: past and cancelled windows can be deleted), nothing written since.
    const [locked] = await tx.select({ id: maintenanceWindows.id }).from(maintenanceWindows).where(and(
      eq(maintenanceWindows.id, row.id),
      sql`date_trunc('milliseconds', ${maintenanceWindows.updatedAt}) = ${row.updatedAt.toISOString()}::timestamptz`,
    )).for("update");
    if (!locked) return "changed" as const;
    // Nothing writes the row when an occurrence starts: re-check the clock under the lock.
    if (windowState(row, new Date()) === "active") return "active" as const;
    await lockPostComponents(tx, row.id);
    // Lock every linked post: one reopened before commit would otherwise be left open and unlinked.
    const linkedPosts = await tx.select({ id: statusPageIncidents.id, status: statusPageIncidents.status }).from(statusPageIncidents)
      .where(eq(statusPageIncidents.maintenanceWindowId, row.id)).orderBy(statusPageIncidents.id).for("update");
    const posted = linkedPosts.some((post) => post.status !== "resolved");
    if (posted) {
      if (state === "scheduled") return "on_status_page" as const;
      // A post reopened after the read skipped loadForWrite's status-page permission checks.
      if (!onStatusPage) return "changed" as const;
      // Subscribers of a cancelled window were told when it was cancelled; a completed one's were never told it ended.
      if (state === "cancelled") await resolveLinkedPosts(tx, row.id, actor.userId, new Date(), "maintenanceCancelledBody", false);
      else await resolveLinkedPosts(tx, row.id, actor.userId, new Date(), "maintenanceEndBody");
    }
    await tx.delete(maintenanceWindows).where(eq(maintenanceWindows.id, row.id));
    return "deleted" as const;
  });
  if (outcome === "changed") return CHANGED;
  if (outcome === "active") return { ok: false, code: "conflict", error: "End the window before deleting it" };
  if (outcome === "on_status_page") return { ok: false, code: "conflict", error: "This window is on a status page. Cancel it first." };
  await audit(actor, "maintenance_window_deleted", row.id, { source });
  return { ok: true };
}

/**
 * Tick: moves each live window whose occurrence is over to its next one, or completes it. The worker never mutes
 * past occurrence_ends_at, so a missed tick only delays the next occurrence (fails open, toward alerting).
 */
export async function advanceMaintenanceWindows(now = new Date()): Promise<number> {
  // A result checked just before the end can be saved minutes later; it still matches the stored occurrence
  // until the tick moves on, so the tick waits a grace period (schedules keep 2 hours between occurrences).
  const due = await db.select().from(maintenanceWindows).where(and(
    isNull(maintenanceWindows.cancelledAt),
    isNull(maintenanceWindows.completedAt),
    or(lte(maintenanceWindows.occurrenceEndsAt, new Date(now.getTime() - ADVANCE_GRACE_MS)), isNull(maintenanceWindows.occurrenceEndsAt)),
  )).limit(500);
  let advanced = 0;
  for (const row of due) {
    const next = row.recurrence === "once" ? null : nextOccurrence(scheduleOf(row), row.occurrenceEndsAt && row.occurrenceEndsAt > now ? row.occurrenceEndsAt : now, row.occurrenceStartsAt);
    const moved = await db.update(maintenanceWindows).set(
      next ? { occurrenceStartsAt: next.startsAt, occurrenceEndsAt: next.endsAt, updatedAt: nextVersion } : { completedAt: now, updatedAt: nextVersion },
    ).where(unchanged(row)).returning({ id: maintenanceWindows.id });
    // A window changed meanwhile (edited, ended, cancelled) is left as it is; only real moves count.
    if (moved.length) advanced += 1;
  }
  return advanced;
}
