import { and, asc, desc, eq, ilike, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import {
  jobs,
  monitors,
  onCallSchedules,
  requirementCoverageSnapshots,
  requirements,
  sreIncidents,
  sreServices,
  statusPages,
  tests,
  type MonitorConfig,
} from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { heartbeatDisplayState } from "@/lib/heartbeat/state";
import { maskUrlPassword } from "@/lib/mask-url-password";
import { monitorTargetForRead } from "@/lib/monitor-read-config";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { containsPattern } from "@/lib/requirements/like";
import { db } from "@/utils/db";

export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 100;
const PER_TYPE = 5;
/** One more than is shown tells whether the full list has more. */
const ROWS = PER_TYPE + 1;
// shortcut: the first 500 monitor matches are checked against the masked address, so more than 500 that match only in a hidden part can crowd out a real one; page through them if a project outgrows it.
const MASKED_ROWS = 500;

/** In the order the palette shows them; each name is also the page's key in NAV. */
export type SearchType = "incidents" | "monitors" | "tests" | "jobs" | "services" | "statusPages" | "requirements" | "onCall";
export type SearchItem = {
  id: string;
  name: string;
  /** Stored state (severity for an open incident); the palette puts it in words. */
  state?: string;
  /** Monitor address, sent only when the address matched and the name did not. */
  address?: string;
};
/** `overList`: the project holds more than the list page loads, so filtering that page could miss matches. */
export type SearchGroup = { type: SearchType; items: SearchItem[]; more: boolean; overList?: true };
/** What a list page loads, and its newest-rows limit (the same numbers as in each list's own request). */
type ListPage = { table: PgTable; where: SQL | undefined; limit: number };

/** Names in the person's current project that contain `text`, only of the types they may see. Same filters as each list. */
export async function searchProject(text: string, context: AuthContext): Promise<SearchGroup[]> {
  const pattern = containsPattern(text);
  const startsFirst = (name: PgColumn): SQL[] => [desc(ilike(name, pattern.slice(1))), asc(name)];
  const here = (table: { projectId: PgColumn; organizationId: PgColumn }) =>
    and(eq(table.projectId, context.project.id), eq(table.organizationId, context.organizationId));

  const searches: Array<{ type: SearchType; resource: Parameters<typeof checkPermissionWithContext>[0]; run: () => Promise<SearchItem[]>; list?: ListPage }> = [
    {
      type: "incidents",
      resource: "sre_incident",
      list: { table: sreIncidents, where: and(here(sreIncidents), ne(sreIncidents.status, "resolved")), limit: 500 },
      run: () => db.select({ id: sreIncidents.id, name: sreIncidents.title, state: sreIncidents.severity }).from(sreIncidents)
        .where(and(here(sreIncidents), ne(sreIncidents.status, "resolved"), ilike(sreIncidents.title, pattern)))
        .orderBy(asc(sreIncidents.severity), desc(sreIncidents.createdAt)).limit(ROWS),
    },
    {
      type: "monitors",
      resource: "monitor",
      list: { table: monitors, where: and(eq(monitors.projectId, context.project.id), eq(monitors.organizationId, context.organizationId), liveMonitor()), limit: 200 },
      run: () => searchMonitors(text, pattern, context),
    },
    {
      type: "tests",
      resource: "test",
      list: { table: tests, where: here(tests), limit: 200 },
      run: () => db.select({ id: tests.id, name: tests.title }).from(tests)
        .where(and(here(tests), ilike(tests.title, pattern))).orderBy(...startsFirst(tests.title)).limit(ROWS),
    },
    {
      type: "jobs",
      resource: "job",
      list: { table: jobs, where: and(here(jobs), liveJob()), limit: 100 },
      run: () => db.select({
        id: jobs.id,
        name: jobs.name,
        // A blocked run leaves the job itself "pending"; the jobs list reads the newest run too.
        state: sql<string>`CASE WHEN (SELECT r.status FROM runs r WHERE r.job_id = jobs.id ORDER BY r.created_at DESC NULLS FIRST LIMIT 1) = 'blocked' THEN 'blocked' ELSE jobs.status END`,
      }).from(jobs)
        .where(and(here(jobs), liveJob(), ilike(jobs.name, pattern))).orderBy(...startsFirst(jobs.name)).limit(ROWS),
    },
    {
      type: "services",
      resource: "sre_service",
      run: () => db.select({ id: sreServices.id, name: sreServices.name, state: sreServices.status }).from(sreServices)
        .where(and(here(sreServices), ne(sreServices.status, "merged"), ilike(sreServices.name, pattern)))
        .orderBy(...startsFirst(sreServices.name)).limit(ROWS),
    },
    {
      type: "statusPages",
      resource: "status_page",
      list: { table: statusPages, where: here(statusPages), limit: 100 },
      run: () => db.select({ id: statusPages.id, name: statusPages.name, state: statusPages.status }).from(statusPages)
        .where(and(here(statusPages), ilike(statusPages.name, pattern))).orderBy(...startsFirst(statusPages.name)).limit(ROWS),
    },
    {
      type: "requirements",
      resource: "requirement",
      list: { table: requirements, where: here(requirements), limit: 500 },
      run: () => db.select({ id: requirements.id, name: requirements.title, state: sql<string>`coalesce(${requirementCoverageSnapshots.status}, 'missing')` })
        .from(requirements)
        .leftJoin(requirementCoverageSnapshots, eq(requirements.id, requirementCoverageSnapshots.requirementId))
        .where(and(here(requirements), ilike(requirements.title, pattern))).orderBy(...startsFirst(requirements.title)).limit(ROWS),
    },
    {
      // Every project of the organization shares its schedules.
      type: "onCall",
      resource: "sre_incident",
      run: () => db.select({ id: onCallSchedules.id, name: onCallSchedules.name }).from(onCallSchedules)
        .where(and(eq(onCallSchedules.organizationId, context.organizationId), ilike(onCallSchedules.name, pattern)))
        .orderBy(...startsFirst(onCallSchedules.name)).limit(ROWS),
    },
  ];

  const groups = await Promise.all(
    searches
      .filter(({ resource }) => checkPermissionWithContext(resource, "view", context))
      .map(async ({ type, run, list }): Promise<SearchGroup> => {
        const rows = await run();
        const more = rows.length > PER_TYPE;
        const overList = more && list && (await db.select({ one: sql`1` }).from(list.table).where(list.where).offset(list.limit).limit(1)).length > 0;
        return { type, items: rows.slice(0, PER_TYPE), more, ...(overList && { overList }) };
      }),
  );
  return groups.filter(({ items }) => items.length > 0);
}

async function searchMonitors(text: string, pattern: string, context: AuthContext): Promise<SearchItem[]> {
  const canUpdate = checkPermissionWithContext("monitor", "update", context);
  const named = ilike(monitors.name, pattern);
  const rows = await db.select({
    id: monitors.id,
    name: monitors.name,
    named: sql<boolean>`${named}`,
    target: monitors.target,
    type: monitors.type,
    status: monitors.status,
    enabled: monitors.enabled,
    frequencyMinutes: monitors.frequencyMinutes,
    config: sql<MonitorConfig>`jsonb_build_object('heartbeat', ${monitors.config}->'heartbeat')`,
    heartbeatState: monitors.heartbeatState,
    createdAt: monitors.createdAt,
  }).from(monitors)
    .where(and(
      eq(monitors.projectId, context.project.id),
      eq(monitors.organizationId, context.organizationId),
      liveMonitor(),
      // A synthetic monitor stores its test id as the target; that is not an address.
      or(named, and(notInArray(monitors.type, ["heartbeat", "synthetic_test"]), ilike(monitors.target, pattern))),
    ))
    .orderBy(desc(named), desc(ilike(monitors.name, pattern.slice(1))), asc(monitors.name))
    .limit(MASKED_ROWS);

  return rows
    .map((row) => ({
      ...row,
      // Only the host of an MCP server, as in the Monitors list: its path can hold a key.
      address: row.type === "mcp_server" && URL.canParse(row.target) ? new URL(row.target).host : maskUrlPassword(monitorTargetForRead(row.target, canUpdate)),
    }))
    // A match that touches the part this person sees masked must not show, or the secret could be guessed letter by letter.
    .filter((row) => row.named || row.address.replace(/REDACTED|•••/g, "\0").toLowerCase().includes(text.toLowerCase()))
    .slice(0, ROWS)
    .map((row) => ({
      id: row.id,
      name: row.name,
      state: row.type === "heartbeat" && row.status !== "maintenance" ? heartbeatDisplayState(row) : row.status,
      ...(row.named ? {} : { address: row.address }),
    }));
}
