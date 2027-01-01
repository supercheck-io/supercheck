import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";
import { canChooseAddress, firstStatusPageName, suggestedAddress } from "@/lib/status-pages/address";
import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { notificationProviders } from "@/db/schema";
import { countSeatsInUse } from "@/lib/billing/member-seats";
import { liveMonitor } from "@/lib/deletion/visibility";
import { checkTeamMemberLimit } from "@/lib/middleware/plan-enforcement";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { hasOnCall } from "@/lib/on-call/plan";
import { checkPermissionWithContext, type ProjectPermissionContext } from "@/lib/rbac/middleware";
import { getSetupState, isProjectEmpty } from "@/lib/setup/setup-state";
import { db } from "@/utils/db";
import { FIRST_MONITOR_KEY, type FirstMonitor, type FirstSteps } from "./types";

const RECENT_CHECKS = 30;

type MonitorRow = {
  id: string;
  name: string;
  target: string;
  status: string;
  enabled: boolean;
  frequency_minutes: number;
  provider_ids: unknown;
};

/** The monitor made by the first form, or the project's oldest web page monitor when there is none. */
async function loadMonitor(o: string, p: string, firstId: string | null): Promise<{ monitor: FirstMonitor; providerIds: string[] } | null> {
  const [row] = await db.execute<MonitorRow>(sql`
    SELECT m.id, m.name, m.target, m.status, m.enabled, m.frequency_minutes, m.alert_config->'notificationProviders' AS provider_ids
    FROM monitors m
    WHERE m.organization_id = ${o} AND m.project_id = ${p} AND m.type IN ('website', 'http_request') AND ${liveMonitor("m")}
    ORDER BY (m.id = ${firstId}::uuid) DESC NULLS LAST, m.created_at
    LIMIT 1`);
  if (!row) return null;
  const results = await db.execute<{ is_up: boolean; response_time_ms: number | null; checked_at: string | Date }>(sql`
    SELECT is_up, response_time_ms, checked_at FROM monitor_results
    WHERE monitor_id = ${row.id} ORDER BY checked_at DESC LIMIT ${RECENT_CHECKS}`);
  const last = results[0];
  return {
    monitor: {
      id: row.id,
      name: row.name,
      target: row.target,
      status: row.status,
      responseTimeMs: last?.response_time_ms ?? null,
      nextCheckAt: last && row.enabled ? new Date(new Date(last.checked_at).getTime() + row.frequency_minutes * 60_000).toISOString() : null,
      recent: results.map((r) => r.is_up).reverse(),
    },
    providerIds: Array.isArray(row.provider_ids) ? (row.provider_ids as string[]) : [],
  };
}

/** The email channel the first monitor alerts, else the project's oldest one. */
async function loadAlertChannel(o: string, p: string, preferred: string[]) {
  const rows = await db
    .select({ id: notificationProviders.id, config: notificationProviders.config })
    .from(notificationProviders)
    .where(and(eq(notificationProviders.organizationId, o), eq(notificationProviders.projectId, p), eq(notificationProviders.type, "email")))
    .orderBy(notificationProviders.createdAt)
    .limit(50);
  const row = rows.find((r) => preferred.includes(r.id)) ?? rows[0];
  if (!row) return { channelId: null, address: null };
  try {
    const { emails } = decryptNotificationProviderConfig(row.config, p) as { emails?: unknown };
    return { channelId: row.id, address: typeof emails === "string" ? emails : null };
  } catch (error) {
    // Settings that cannot be read only cost the address, not all the steps.
    console.error("Error reading an email channel for the first steps:", error);
    return { channelId: row.id, address: null };
  }
}

/**
 * The next steps of a new project, each ticked from what really happened. Sent tests are read from the audit log:
 * delivery records are pruned after days, which would untick a step.
 */
export async function getFirstSteps(ctx: ProjectPermissionContext): Promise<FirstSteps> {
  const o = ctx.organizationId;
  const p = ctx.project.id;
  const can = (resource: Parameters<typeof checkPermissionWithContext>[0], action: string) => checkPermissionWithContext(resource, action, ctx);

  const [state, empty] = await Promise.all([
    getSetupState(o, p, ctx.userId),
    isProjectEmpty(o, p),
  ]);
  const firstId = state.draft.created?.[FIRST_MONITOR_KEY] ?? null;
  // The first form's "no website" answer. A project already in use that left the older setup half done has no such mark.
  const skippedForm = state.skipped.includes("app") && !state.draft.completed;
  const unfinished = empty ? state.status === "not_started" || state.status === "in_progress" : state.status === "in_progress" && skippedForm;
  const base = { canStart: unfinished && empty && can("monitor", "create") };
  if (!firstId && !unfinished) return { ...base, visible: false, monitor: null };

  const canAlert = can("notification", "update");
  const canInvite = can("invitation", "create");
  const canPage = can("sre_incident", "configure") && (await hasOnCall(o));
  const canPublish = can("status_page", "create") && can("status_page", "update");

  const [watched, [ticks], seats] = await Promise.all([
    loadMonitor(o, p, firstId),
    db.execute<{ alert: boolean; on_call: boolean; published: boolean; has_page: boolean }>(sql`
      SELECT
        (EXISTS (SELECT 1 FROM audit_logs a WHERE a.action = 'notification_provider_test_sent' AND a.organization_id = ${o}
           AND a.details->'metadata'->>'projectId' = ${p} AND a.details->>'success' = 'true')
         OR EXISTS (SELECT 1 FROM alert_history h WHERE h.project_id = ${p} AND h.status = 'sent')) AS alert,
        EXISTS (SELECT 1 FROM audit_logs a JOIN escalation_policies e ON e.id::text = a.details->>'resourceId'
          WHERE a.action = 'on_call_test_page_sent' AND a.organization_id = ${o} AND e.organization_id = ${o} AND e.project_id = ${p}
            AND (EXISTS (SELECT 1 FROM notification_policies n WHERE n.project_id = ${p} AND n.escalation_policy_id = e.id) OR EXISTS (SELECT 1 FROM sre_services s WHERE s.project_id = ${p} AND s.escalation_policy_id = e.id))) AS on_call,
        EXISTS (SELECT 1 FROM status_pages s WHERE s.organization_id = ${o} AND s.project_id = ${p} AND s.status = 'published') AS published,
        EXISTS (SELECT 1 FROM status_pages s WHERE s.organization_id = ${o} AND s.project_id = ${p} AND s.status = 'draft') AS has_page`),
    canInvite
      ? countSeatsInUse(db, o).then(async (used) => {
          const check = await checkTeamMemberLimit(o, used);
          return { used, limit: "limit" in check && typeof check.limit === "number" ? check.limit : null };
        })
      : null,
  ]);

  return {
    ...base,
    visible: canAlert || canInvite || canPage || canPublish,
    monitor: can("monitor", "view") ? (watched?.monitor ?? null) : null,
    ...(canAlert ? { alert: { done: ticks.alert, ...(await loadAlertChannel(o, p, watched?.providerIds ?? [])) } } : {}),
    // Members and open invitations both hold a seat, so a second seat means someone else was asked.
    ...(seats ? { team: { done: seats.used > 1, ...seats } } : {}),
    ...(canPage ? { onCall: { done: ticks.on_call, canSetUp: can("organization", "update") } } : {}),
    ...(canPublish ? { statusPage: {
            done: ticks.published,
            ...(watched && !ticks.published && !ticks.has_page && canChooseAddress(getEffectiveStatusPageDomain())
              ? { newAddress: suggestedAddress(firstStatusPageName(watched.monitor.target)) }
              : {}),
          } } : {}),
  };
}
