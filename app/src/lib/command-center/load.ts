import "server-only";

import { alias } from "drizzle-orm/pg-core";
import { and, desc, eq, exists, gte, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";

import { jobs, maintenanceWindows, member, monitors, onCallRuns, sreAlertEvents, sreIncidentAlerts, sreIncidentResources, sreIncidents, sreServiceResources, sreServices, statusPageComponentMonitors, statusPageComponents, user } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { isCloudHosted } from "@/lib/feature-flags";
import { channelsOptional } from "@/lib/incident-settings";
import { failedJobs, jobResults, monitorState, statusPageSummary } from "@/lib/mobile/home";
import { getWaitingIncidents } from "@/lib/mobile/on-call";
import { getDailyCycleCounts } from "@/lib/monitor-availability";
import { incidentPagingWithNext } from "@/lib/on-call/manage";
import { picturesOf } from "@/lib/on-call/pictures";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isNoEvidenceBrief, storedRootCause } from "@/lib/sre/evidence-brief-summary";
import { recoveredByMonitors, resolvesWithItsMonitors } from "@/lib/sre/incident-lifecycle";
import { findOpenIncidentsByMonitor } from "@/lib/sre/incident-resources";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { getServiceStates } from "@/lib/sre/service-health";
import { checkedSince, staleComponentIds } from "@/lib/status-pages/stale-components";
import { withDeadline } from "@/lib/with-deadline";
import { db } from "@/utils/db";

import { onCallNow } from "./on-call-now";
import { topLine, type OpenIncident, type Paging, type Part, type TopLineInput } from "./top-line";
import { HEALTH_ORDER, type CommandCenter, type HealthState, type MonitorState, type ServiceHealthState, type Uptime, type WatchedService } from "./types";

const PART_DEADLINE_MS = 8_000;
/** For what is read after another part. Both together stay below the browser's own limit. */
const SECOND_DEADLINE_MS = 4_000;
/** All reads for the incident list: later ones get what the earlier left. */
const INCIDENTS_DEADLINE_MS = 15_000;
const MAX_INCIDENTS = 50;
const MAX_JOBS = 20;
// shortcut: a project with more failed jobs than this shows this number, count them in the query when that happens.
const COUNTED_JOBS = 500;
const MAX_WATCHED = 50;
const MAX_PAGES = 5;
const FIXED_DAYS = 7;
const UPTIME_DAYS = 30;
const acknowledger = alias(user, "acknowledger");

const iso = (date: Date | null) => date?.toISOString() ?? null;
const read = <T>(part: Part<T>) => (part && part !== "failed" ? part.data : null);

/** Each part on its own: one that fails or hangs is reported as failed and the rest still shows. */
function part<T>(name: string, allowed: boolean, load: () => Promise<T>, deadline = PART_DEADLINE_MS): Promise<Part<T>> {
  if (!allowed) return Promise.resolve(null);
  return withDeadline(load().then((data) => ({ data }), (error: unknown) => {
    // Name only: a failed query's message carries its parameters.
    console.error(`Command Center: ${name} failed:`, error instanceof Error ? error.name : "Unknown error");
    return "failed" as const;
  }), deadline, "failed" as const);
}

async function loadMonitors(context: AuthContext, now: Date) {
  const rows = await db
    .select({
      id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, enabled: monitors.enabled, frequencyMinutes: monitors.frequencyMinutes,
      lastCheckAt: monitors.lastCheckAt, createdAt: monitors.createdAt, updatedAt: monitors.updatedAt, since: monitors.lastStatusChangeAt, alertConfig: monitors.alertConfig, state: monitorState(now),
    })
    .from(monitors)
    .where(and(eq(monitors.projectId, context.project.id), eq(monitors.organizationId, context.organizationId), liveMonitor()))
    .orderBy(monitors.name);
  const windows = rows.some((row) => row.state === "planned")
    ? await db.select({ endsAt: maintenanceWindows.occurrenceEndsAt }).from(maintenanceWindows)
      .where(and(
        eq(maintenanceWindows.projectId, context.project.id), eq(maintenanceWindows.organizationId, context.organizationId), isNull(maintenanceWindows.cancelledAt),
        sql`${maintenanceWindows.occurrenceStartsAt} <= ${now.toISOString()}::timestamptz`, sql`${maintenanceWindows.occurrenceEndsAt} > ${now.toISOString()}::timestamptz`,
      ))
      .limit(2)
    : [];

  // A heartbeat is stored when the customer's script calls, so its silence says nothing about our checks.
  const checked = rows.filter((row) => row.type !== "heartbeat");
  const links = (componentId: (row: (typeof rows)[number]) => string) => checked.map((row) => ({ ...row, componentId: componentId(row) }));
  const staleIds = staleComponentIds(links((row) => row.id), now.getTime());
  const stopped = staleComponentIds(links(() => "project"), now.getTime()).size > 0;
  const lastCheckAt = checked.reduce<Date | null>((last, row) => (row.lastCheckAt && (!last || row.lastCheckAt > last) ? row.lastCheckAt : last), null);
  // After a pause no check was missed until the resume.
  const stoppedAt = checked.filter((row) => row.state !== "paused").reduce<Date | null>((last, row) => {
    const since = checkedSince(row);
    return since && (!last || since > last) ? since : last;
  }, null);

  const counts = { up: 0, down: 0, planned: 0, paused: 0, pending: 0 };
  for (const row of rows) counts[row.state] += 1;
  return { rows, counts, staleIds, lastCheckAt, stoppedSince: stopped ? stoppedAt : null, plannedUntil: windows.length === 1 ? windows[0]!.endsAt : null };
}
type Monitors = Awaited<ReturnType<typeof loadMonitors>>;
/** An old result does not say that a monitor is up now. */
const isUp = ({ staleIds }: Monitors, row: Monitors["rows"][number]) => row.state === "up" && !staleIds.has(row.id);

const incidentScope = (context: AuthContext) => and(eq(sreIncidents.projectId, context.project.id), eq(sreIncidents.organizationId, context.organizationId));

/** `only`: these, also when there are more open incidents than are shown. */
async function loadIncidents(context: AuthContext, only?: string[]) {
  return db
    .select({
      id: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, status: sreIncidents.status, createdAt: sreIncidents.createdAt,
      reopenedAt: sreIncidents.reopenedAt, resolvedAt: sreIncidents.resolvedAt, acknowledgedAt: sreIncidents.acknowledgedAt, assigneeId: user.id, assigneeName: user.name, acknowledgerId: acknowledger.id, acknowledgerName: acknowledger.name, serviceName: sreServices.name, rootCause: sreIncidents.rootCauseSummary, confidence: sreIncidents.confidenceScore,
      // As text, a Date drops the microseconds.
      outage: sql<string>`coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt})::text`,
    })
    .from(sreIncidents)
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    // As on the timeline: no name of someone outside the organization.
    .leftJoin(acknowledger, and(eq(acknowledger.id, sreIncidents.acknowledgedByUserId), exists(db.select({ id: member.id }).from(member).where(and(eq(member.userId, acknowledger.id), eq(member.organizationId, sreIncidents.organizationId))))))
    .leftJoin(sreServices, eq(sreServices.id, sreIncidents.primaryServiceId))
    .where(and(incidentScope(context), ne(sreIncidents.status, "resolved"), only && inArray(sreIncidents.id, only)))
    // One that is fixed and only being watched comes after those that still hurt; then most severe, then oldest.
    .orderBy(sql`${sreIncidents.status} = 'verifying'`, sreIncidents.severity, sreIncidents.createdAt)
    .limit(MAX_INCIDENTS + 2);
}

/** Which jobs these incidents are about. */
async function loadIncidentJobs(incidentIds: string[]) {
  return db.selectDistinct({ incidentId: sreIncidentAlerts.incidentId, jobId: sreAlertEvents.sourceId }).from(sreIncidentAlerts).innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
    .where(and(inArray(sreIncidentAlerts.incidentId, incidentIds), eq(sreAlertEvents.sourceType, "job"), ne(sreIncidentAlerts.role, "red_herring")));
}

/** The first row is the one the top line is about. */
function asIncidents(rows: Awaited<ReturnType<typeof loadIncidents>>) {
  const open: OpenIncident[] = rows.map((row) => ({
    id: row.id, number: row.number, title: row.title, severity: row.severity, displayStatus: getDisplayStatus(row.status, row.acknowledgedAt).value, serviceName: row.serviceName,
    openedAt: row.createdAt.toISOString(), openingAt: (row.reopenedAt ?? row.createdAt).toISOString(), acknowledgedAt: iso(row.acknowledgedAt), assignee: row.assigneeId ? { id: row.assigneeId, name: row.assigneeName! } : null,
    acknowledgedBy: row.acknowledgerId ? { id: row.acknowledgerId, name: row.acknowledgerName! } : null,
  }));
  // An investigation that found no cause is stored with a confidence of 0: its text says so, and is no likely cause.
  const cause = rows[0]?.confidence != null && Number(rows[0].confidence) === 0 ? null : rows[0]?.rootCause ?? null;
  return { open, rows, outage: rows[0]?.outage, cause: cause && !isNoEvidenceBrief(cause) ? storedRootCause(cause, 300) : null };
}

/** Which of these pages show visitors one of the monitors or services, or a service that watches one of the monitors. */
async function pagesShowing(pageIds: string[], monitorIds: string[], incidentIds: string[]) {
  const affected = db.select({ id: sreIncidentResources.resourceId }).from(sreIncidentResources).where(and(inArray(sreIncidentResources.incidentId, incidentIds), eq(sreIncidentResources.resourceType, "service")));
  const primary = db.select({ id: sreIncidents.primaryServiceId }).from(sreIncidents).where(inArray(sreIncidents.id, incidentIds));
  const rows = await db.selectDistinct({ id: statusPageComponents.statusPageId }).from(statusPageComponents)
    .leftJoin(statusPageComponentMonitors, eq(statusPageComponentMonitors.componentId, statusPageComponents.id))
    .leftJoin(sreServiceResources, and(eq(sreServiceResources.serviceId, statusPageComponents.serviceId), eq(sreServiceResources.resourceType, "monitor")))
    .where(and(inArray(statusPageComponents.statusPageId, pageIds), eq(statusPageComponents.showcase, true), or(
      inArray(statusPageComponentMonitors.monitorId, monitorIds), inArray(sreServiceResources.resourceId, monitorIds),
      inArray(statusPageComponents.serviceId, affected), inArray(statusPageComponents.serviceId, primary),
    )));
  return new Set(rows.map((row) => row.id));
}

async function loadFixed(context: AuthContext, now: Date) {
  const rows = await db.select({ id: sreIncidents.id, title: sreIncidents.title, resolvedAt: sreIncidents.resolvedAt, createdAt: sreIncidents.createdAt }).from(sreIncidents)
    .where(and(incidentScope(context), eq(sreIncidents.status, "resolved"), gte(sreIncidents.resolvedAt, new Date(now.getTime() - FIXED_DAYS * 86_400_000))))
    .orderBy(desc(sreIncidents.resolvedAt)).limit(3);
  return rows.map((row) => ({ id: row.id, title: row.title, resolvedAt: row.resolvedAt!.toISOString(), openedAt: row.createdAt.toISOString() }));
}

async function loadPaging(context: AuthContext, incidentId: string, outage: string): Promise<Paging & { nextUserId: string | null }> {
  const [result, [run]] = await Promise.all([
    incidentPagingWithNext(context, incidentId),
    db.select({ id: onCallRuns.id }).from(onCallRuns).where(and(eq(onCallRuns.incidentId, incidentId), eq(onCallRuns.projectId, context.project.id), sql`${onCallRuns.openedAt} = ${outage}::timestamptz`)),
  ]);
  if (!result.ok) throw new Error("Paging could not be read");
  const paging = result.paging;
  const now = paging?.pagedNow;
  // One page goes out in several ways: the first that arrived counts.
  const sentAt = now && (now.sentAt ?? paging.pages.find((page) => page.status === "sent" && page.step === now.step && page.person?.id === now.person?.id && page.channel?.id === now.channel?.id)?.sentAt ?? null);
  return {
    runId: run?.id ?? null,
    status: paging?.status ?? "none",
    now: now && (now.person ?? now.channel) ? { id: now.person?.id ?? null, name: (now.person ?? now.channel)!.name, at: (sentAt ?? now.at).toISOString(), sent: Boolean(sentAt), channel: !now.person, quiet: now.quiet } : null,
    next: paging?.next ? { name: paging.next.name ?? (paging.next.type === "admins" ? "Project admins" : "Next step"), at: paging.next.at.toISOString() } : null,
    nextUserId: result.nextUserId,
  };
}

const listServices = (context: AuthContext) =>
  db.select({ id: sreServices.id, name: sreServices.name }).from(sreServices)
    .where(and(eq(sreServices.projectId, context.project.id), eq(sreServices.organizationId, context.organizationId), ne(sreServices.status, "merged")))
    .orderBy(sreServices.name);

const MONITOR_ORDER: MonitorState[] = ["down", "unchecked", "planned", "pending", "paused", "up"];
const worstFirst = <T extends { state: string }>(rows: T[], order: string[]) => [...rows].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));

async function loadServices(context: AuthContext, monitorPart: Promise<Part<Monitors>>): Promise<WatchedService[]> {
  const services = await listServices(context);
  if (!services.length) return [];
  const states = await getServiceStates({ organizationId: context.organizationId, projectId: context.project.id });
  const watched = read(await monitorPart);
  const byId = new Map(watched?.rows.map((row) => [row.id, row]));
  return services.map((service) => {
    const found = states.get(service.id);
    const mine = found?.monitorIds.flatMap((id) => byId.get(id) ?? []) ?? [];
    const running = mine.filter((row) => row.state !== "paused");
    const unchecked = running.length > 0 && running.every((row) => watched!.staleIds.has(row.id));
    const state: HealthState = unchecked ? "unchecked"
      : found?.watching ? "watching"
      : !found || found.health === "unknown" ? (running.length > 0 && running.every((row) => row.state === "planned") ? "planned" : "unchecked")
      : found.health;
    return { ...service, monitors: found?.monitorIds.length ?? 0, state };
  });
}

/**
 * The state of each service for the Services list, as the Command Center shows it, by service id. `unlinked`: it has no
 * monitor and no job, so there is nothing to check. Null when it could not be read, also when only the monitors could
 * not: their last results may be old.
 */
export async function getServiceHealthStates(context: AuthContext, now = new Date()): Promise<Record<string, ServiceHealthState> | null> {
  if (!checkPermissionWithContext("sre_service", "view", context)) return null;
  const monitorsRead = part("monitors", checkPermissionWithContext("monitor", "view", context), () => loadMonitors(context, now));
  const [services, withJob, watched] = await Promise.all([
    part("services", true, () => loadServices(context, monitorsRead)),
    part("service jobs", true, () =>
      db.selectDistinct({ id: sreServiceResources.serviceId }).from(sreServiceResources)
        .innerJoin(jobs, eq(jobs.id, sreServiceResources.resourceId))
        .where(and(eq(sreServiceResources.resourceType, "job"), eq(jobs.projectId, context.project.id), eq(jobs.organizationId, context.organizationId), liveJob()))),
    monitorsRead,
  ]);
  const list = read(services);
  const jobLinks = read(withJob);
  if (!list || !jobLinks || watched === "failed") return null;
  const hasJob = new Set(jobLinks.map((row) => row.id));
  return Object.fromEntries(list.map(({ id, monitors: linked, state }) => [id, state === "unchecked" && !linked && !hasJob.has(id) ? "unlinked" : state]));
}

/** Everything the home page shows for one project, in one answer. */
export async function getCommandCenter(context: AuthContext, now = new Date()): Promise<CommandCenter> {
  const { center, nextUserId } = await readCommandCenter(context, now);
  const { pager } = center.line;
  if (!pager) return center;
  // The line is the phone's too, so what only this page shows stays beside it. The next person, when there is one, is the last.
  const ids = pager.map((person, index) => person.id ?? (index === pager.length - 1 ? nextUserId : null));
  const pictures = read(await part("pictures", true, () => picturesOf(context.organizationId, ids.filter((id) => id !== null)), SECOND_DEADLINE_MS));
  return { ...center, pagerPictures: ids.map((userId) => ({ userId, image: (userId && pictures?.get(userId)) || null })) };
}

/**
 * The answer together with the rows behind it, so that the phone's Home shows the same sentence for the same data
 * without reading those rows again. `fixed`: the phone lists recently resolved incidents its own way.
 */
export async function readCommandCenter(context: AuthContext, now: Date, { fixed = true } = {}) {
  const can = (resource: Parameters<typeof checkPermissionWithContext>[0], action = "view") => checkPermissionWithContext(resource, action, context);
  const scope = { organizationId: context.organizationId, projectId: context.project.id };
  const monitorsRead = part("monitors", can("monitor"), () => loadMonitors(context, now));
  const startedAt = Date.now();
  const incidentRowsRead = part("incidents", can("sre_incident"), () => loadIncidents(context));
  const linksRead = Promise.all([incidentRowsRead, monitorsRead]).then(([found, watched]) =>
    part("incident monitors", Boolean(read(found)?.length && read(watched)), () => findOpenIncidentsByMonitor(scope, read(watched)!.rows.map((row) => row.id)), SECOND_DEADLINE_MS));
  const incidentsRead = incidentRowsRead.then(async (found) => {
    if (!found || found === "failed") return found;
    const rows = found.data;
    if (rows.length > MAX_INCIDENTS) {
      // Many may be over by now: one that was cut off while its monitor is down must still count.
      const [links, watched] = await Promise.all([linksRead, monitorsRead]);
      const loaded = new Set(rows.map((row) => row.id));
      const cut = read(watched)?.rows.flatMap((row) => (row.state === "down" ? read(links)?.get(row.id)?.map((incident) => incident.id).filter((id) => !loaded.has(id)) ?? [] : [])) ?? [];
      const more = await part("incidents that were cut off", cut.length > 0, () => loadIncidents(context, cut), SECOND_DEADLINE_MS);
      // Without them the rest could say "Recovered" while a monitor is down.
      if (more === "failed") return more;
      rows.push(...(read(more) ?? []));
    }
    // Somebody has it: only its own alerts can say that the problem is over, not monitors that are merely up.
    const recovered = new Set<string>();
    const findRecovered = async (some: Array<Pick<(typeof rows)[number], "id" | "acknowledgedAt" | "status">>) => {
      const held = some.filter((row) => row.acknowledgedAt && row.status !== "verifying").map((row) => row.id);
      const ids = read(await part("recovery", held.length > 0, () => recoveredByMonitors(held), SECOND_DEADLINE_MS));
      if (!ids?.length) return;
      const [links, watched] = await Promise.all([linksRead, monitorsRead]);
      const mine = new Map<string, boolean[]>();
      for (const row of read(watched)?.rows ?? []) for (const { id } of read(links)?.get(row.id) ?? []) mine.set(id, [...(mine.get(id) ?? []), isUp(read(watched)!, row)]);
      for (const id of ids) if (mine.get(id)?.every(Boolean)) recovered.add(id);
    };
    await findRecovered(rows);
    // Too few of those read still hurt to fill the list: more that do may come after them.
    const hurts = rows.filter((row) => row.status !== "verifying" && !recovered.has(row.id)).length;
    if (rows.length > MAX_INCIDENTS && hurts <= MAX_INCIDENTS) {
      const more = await part("incidents after those that recovered", true, async () => {
        const rest = await db.select({ id: sreIncidents.id, acknowledgedAt: sreIncidents.acknowledgedAt, status: sreIncidents.status }).from(sreIncidents)
          .where(and(incidentScope(context), notInArray(sreIncidents.status, ["resolved", "verifying"]), notInArray(sreIncidents.id, rows.map((row) => row.id))))
          .orderBy(sreIncidents.severity, sreIncidents.createdAt);
        await findRecovered(rest);
        const hurting = rest.filter((row) => !recovered.has(row.id)).slice(0, MAX_INCIDENTS + 1).map((row) => row.id);
        return hurting.length ? loadIncidents(context, hurting) : [];
      }, Math.max(1, INCIDENTS_DEADLINE_MS - (Date.now() - startedAt)));
      if (more === "failed" && !hurts) return more;
      rows.push(...(read(more) ?? []));
    }
    if (recovered.size) {
      // Those that still hurt came from several reads: most severe first again, then oldest.
      const over = (row: (typeof rows)[number]) => row.status === "verifying" || recovered.has(row.id);
      rows.sort((a, b) => Number(over(a)) - Number(over(b)) || (over(a) ? 0 : a.severity.localeCompare(b.severity) || a.createdAt.getTime() - b.createdAt.getTime()));
    }
    // Several and all only watched: one that is down again comes first.
    if (rows.length > 1 && (rows[0]!.status === "verifying" || recovered.has(rows[0]!.id))) {
      const [links, watched] = await Promise.all([linksRead, monitorsRead]);
      const failing = new Set(read(watched)?.rows.flatMap((row) => (row.state === "down" ? read(links)?.get(row.id)?.map((incident) => incident.id) ?? [] : [])));
      rows.sort((a, b) => Number(failing.has(b.id)) - Number(failing.has(a.id)));
    }
    return { data: { ...asIncidents(rows), recovered } };
  });
  // Parts of their own: when one hangs, the incident itself still shows.
  const pagingRead = incidentsRead.then((found) => {
    const incidents = read(found);
    const worst = incidents?.open[0];
    return part("paging", Boolean(worst && !worst.acknowledgedAt), () => loadPaging(context, worst!.id, incidents!.outage!), SECOND_DEADLINE_MS);
  });
  const closesRead = incidentsRead.then((found) => {
    const worst = read(found)?.open[0];
    return part("automatic resolve", worst?.displayStatus === "monitoring" && !worst.acknowledgedAt, () => resolvesWithItsMonitors(worst!.id), SECOND_DEADLINE_MS);
  });
  const [monitorPart, incidentPart, pagingPart, closesPart, linksPart, jobPart, pagePart, onCallPart, waitingPart, servicePart, fixedPart, incidentJobsPart, jobResultsPart] = await Promise.all([
    monitorsRead,
    incidentsRead,
    pagingRead,
    closesRead,
    linksRead,
    part("jobs", can("job"), () => failedJobs(context, now, COUNTED_JOBS)),
    part("status pages", can("status_page"), () => statusPageSummary(context, Number.MAX_SAFE_INTEGER)),
    part("on-call", can("sre_incident"), () => onCallNow(context, now)),
    part("waiting incidents", true, () => getWaitingIncidents(context.userId)),
    part("services", can("sre_service"), () => loadServices(context, monitorsRead)),
    part("fixed incidents", fixed && can("sre_incident"), () => loadFixed(context, now)),
    incidentsRead.then((found) => {
      const open = read(found)?.open.map((incident) => incident.id) ?? [];
      return part("incident jobs", open.length > 0, () => loadIncidentJobs(open), SECOND_DEADLINE_MS);
    }),
    // With monitors, the line is about those.
    monitorsRead.then((found) => part("job results", can("job") && read(found)?.rows.length === 0, () => jobResults(context), SECOND_DEADLINE_MS)),
  ]);

  const watched = read(monitorPart);
  const incidents = read(incidentPart);
  const onCall = read(onCallPart);
  const waiting = read(waitingPart);
  const services = read(servicePart) ?? [];
  const jobs = (read(jobPart) ?? []).map((job) => ({ jobId: job.jobId, jobName: job.jobName, runId: job.runId, at: job.at.toISOString() }));
  const byMonitor = read(linksPart);
  // When the links did not load, it is not known which of them belong to the open incident.
  const down = (linksPart === "failed" ? [] : watched?.rows ?? [])
    .filter((row) => row.state === "down" && !byMonitor?.has(row.id))
    .sort((a, b) => (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0));

  const worst = incidents?.open[0];
  const behind = worst ? watched?.rows.filter((row) => byMonitor?.get(row.id)?.some((incident) => incident.id === worst.id)) ?? [] : [];
  const unchecked = watched?.rows.filter((row) => (row.state === "up" || row.state === "pending") && watched.staleIds.has(row.id)) ?? [];
  const planned = watched?.rows.filter((row) => row.state === "planned") ?? [];
  const plannedServices = services.filter((service) => service.state === "planned");
  const nobody = onCall?.nobody && onCall.part.kind === "turns" ? onCall.part.turns[0]! : null;
  const unwell = services.flatMap(({ id, name, state }) => (state === "failing" || state === "degraded" ? [{ id, name, state }] : []));
  const pages = read(pagePart) ?? [];

  const input: TopLineInput = {
    userId: context.userId, project: { id: context.project.id, name: context.project.name }, isCloud: isCloudHosted(),
    can: { acknowledge: can("sre_incident", "update"), declare: can("sre_incident", "create"), createMonitor: can("monitor", "create"), runJobs: can("job", "trigger") },
    monitors: watched ? { data: {
      counts: watched.counts, stoppedSince: iso(watched.stoppedSince),
      down: down.map((row) => ({ id: row.id, name: row.name, since: iso(row.since), opensIncidents: channelsOptional(row.alertConfig) })),
      unchecked: unchecked.map(({ id, name }) => ({ id, name })),
      planned: {
        // A service only stands for its monitors when it holds all that are in planned work.
        names: plannedServices.length === 1 && plannedServices[0]!.monitors === planned.length ? [plannedServices[0]!.name] : planned.map((row) => row.name),
        until: iso(watched.plannedUntil),
      },
    } } : monitorPart === "failed" ? "failed" : null,
    incident: incidents ? { data: worst ? {
      worst, paging: pagingPart, cause: incidents.cause,
      monitors: { up: behind.filter((row) => isUp(watched!, row)).length, total: behind.length, down: behind.filter((row) => row.state === "down").map((row) => row.name), closesItself: read(closesPart) ?? false, alertsRecovered: incidents.recovered.has(worst.id) },
    } : null } : incidentPart === "failed" ? "failed" : null,
    failedJobs: jobPart === "failed" ? "failed" : jobPart && { data: jobs },
    jobResults: jobResultsPart,
    services: servicePart === "failed" ? "failed" : servicePart && { data: unwell },
    openUpdates: pagePart === "failed" ? "failed" : pagePart && { data: pages.filter((page) => page.incident).map(({ id, name }) => ({ id, name })) },
    nobodyOnCall: onCallPart === "failed" ? "failed" : nobody && { scheduleId: nobody.scheduleId, canCover: can("sre_incident", "update"), nextAt: onCall!.nextAt },
    waiting: waiting ? { data: {
      here: waiting.filter((incident) => incident.project.id === scope.projectId).map(({ id, sent }) => ({ id, sent })),
      elsewhere: waiting.some((incident) => incident.project.id !== scope.projectId),
    } } : "failed",
  };
  const line = topLine(input);

  // What the top line already says is not said again.
  const others = (incidents?.open ?? []).filter((incident) => !(["incident", "watching"].includes(line.kind) && incident.id === worst?.id));
  const hurts = Boolean(worst && worst.displayStatus !== "monitoring" && line.kind !== "watching") || Boolean(watched?.counts.down);
  const stopped = line.kind === "checks_stopped";
  // A job whose incident is open shows once, as that incident.
  const listed = new Set([...(others.length < (incidents?.open.length ?? 0) ? [worst!.id] : []), ...others.slice(0, MAX_INCIDENTS).map((incident) => incident.id)]);
  const inIncidents = new Set(read(incidentJobsPart)?.flatMap((row) => (listed.has(row.incidentId) ? [row.jobId] : [])));
  const otherJobs = line.kind === "job_failed" && jobs.length === 1 ? [] : jobs.filter((job) => !inIncidents.has(job.jobId));
  // Every monitor has a fresh result and is up, so a status page that still shows a problem is behind.
  const works = Boolean(watched?.counts.up && incidents) && servicePart !== "failed" && !hurts && !worst && !unwell.length && !stopped && !unchecked.length && !watched!.counts.planned && !watched!.counts.pending;
  // An open problem that visitors of a page would notice there, and that the page says nothing about.
  const silent = hurts && !stopped ? pages.filter((page) => !page.incident).map((page) => page.id) : [];
  const hurting = silent.length ? incidents?.open.filter((incident) => incident.displayStatus !== "monitoring" && !incidents.recovered.has(incident.id)).map((incident) => incident.id) ?? [] : [];
  const broken = silent.length ? watched?.rows.filter((row) => row.state === "down" || byMonitor?.get(row.id)?.some((incident) => hurting.includes(incident.id))).map((row) => row.id) ?? [] : [];
  const untoldPart = await part("status pages without an update", silent.length > 0, () => pagesShowing(silent, broken, hurting), SECOND_DEADLINE_MS);
  const untold = read(untoldPart);
  const list = (watched?.rows ?? []).map((row) => ({ id: row.id, name: row.name, type: row.type, state: row.state !== "paused" && watched!.staleIds.has(row.id) ? "unchecked" as const : row.state, lastCheckAt: iso(row.lastCheckAt) }));

  const center: CommandCenter = {
    at: now.toISOString(), userId: context.userId,
    project: input.project,
    line,
    broken: hurts || Boolean(worst) || unwell.length > 0 || stopped,
    elsewhere: waiting ? { data: waiting.filter((incident) => incident.project.id !== scope.projectId).map(({ id, title, sent, project }) => ({ id, title, sent, project })) } : "failed",
    alsoOpen: {
      incidents: others.slice(0, MAX_INCIDENTS), more: others.length > MAX_INCIDENTS,
      // Without fresh results nothing is known to be down.
      monitors: stopped || (line.kind === "down" && down.length === 1) ? [] : down.slice(0, MAX_WATCHED).map((row) => ({ id: row.id, name: row.name, since: iso(row.since) })),
      moreMonitors: !stopped && down.length > MAX_WATCHED,
      jobs: otherJobs.slice(0, MAX_JOBS), moreJobs: otherJobs.length > MAX_JOBS,
      jobsFailed: jobPart === "failed", incidentsKnown: incidents !== null,
    },
    monitors: watched ? { data: { counts: watched.counts, lastCheckAt: iso(watched.lastCheckAt), stopped: watched.stoppedSince !== null, list: worstFirst(list, MONITOR_ORDER).slice(0, MAX_WATCHED) } } : monitorPart === "failed" ? "failed" : null,
    services: servicePart === "failed" ? "failed" : servicePart && { data: { total: services.length, list: worstFirst(services, HEALTH_ORDER).slice(0, MAX_WATCHED) } },
    onCall: onCallPart === "failed" ? "failed" : onCallPart && { data: onCallPart.data.part },
    statusPages: pagePart === "failed" || untoldPart === "failed" ? "failed" : pagePart && { data: pages.flatMap(({ id, name, incident }) => {
      const problem = untold?.has(id) ? "no_update" as const : works && incident ? "still_open" as const : null;
      return problem ? [{ id, name, problem, canPost: can("status_page", "update") }] : [];
    }).slice(0, MAX_PAGES) },
    fixed: fixedPart,
  };
  return { center, nextUserId: read(pagingPart)?.nextUserId ?? null, works, monitors: monitorPart, incidents: incidentPart, jobs: jobPart, statusPages: pagePart };
}

/** One figure and one bar per day for the whole project, counted like the monitor pages. Null when this person may not see monitors. */
export async function getProjectUptime(context: AuthContext, now = new Date()): Promise<Uptime | null> {
  if (!checkPermissionWithContext("monitor", "view", context)) return null;
  const days = new Map((await getDailyCycleCounts({ organizationId: context.organizationId, projectId: context.project.id, now })).map((day) => [day.date, day]));
  const share = (up: number, total: number) => (total ? (up / total) * 100 : null);
  const all = [...days.values()].reduce((sum, day) => ({ up: sum.up + day.up, total: sum.total + day.total }), { up: 0, total: 0 });
  return {
    percent: share(all.up, all.total),
    days: Array.from({ length: UPTIME_DAYS }, (_, index) => {
      const date = new Date(now.getTime() - (UPTIME_DAYS - 1 - index) * 86_400_000).toISOString().slice(0, 10);
      const day = days.get(date);
      return { date, percent: day ? share(day.up, day.total) : null };
    }),
  };
}
