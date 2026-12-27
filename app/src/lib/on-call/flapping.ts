/**
 * A check that keeps failing and passing. Nobody acknowledged: the next run goes on where the last one was, so the next
 * person is reached. Someone did: they are told without an alarm until ten minutes after their last page. In doubt it rings.
 */
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { sreAlertEvents, type onCallDeliveries } from "@/db/schema";
import { createLogger } from "@/lib/logger/index";
import { INCIDENT_REOPEN_WINDOW_MS, recoverableTrigger } from "@/lib/sre/incident-lifecycle";
import { db } from "@/utils/db";

const logger = createLogger({ module: "on-call" }) as { error: (data: unknown, msg?: string) => void };

type Executor = Pick<typeof db, "execute">;
const QUIET = sql`interval '10 minutes'`;
/** An update still not sent after this is not waited for. */
const UPDATE_WAIT = sql`interval '1 minute'`;

/** A quiet update: a page to a person that belongs to no step. */
export const isUpdate = (page: Pick<typeof onCallDeliveries.$inferSelect, "kind" | "position" | "userId">) => page.kind === "page" && page.position === null && page.userId !== null;

const mine = alias(sreAlertEvents, "mine");
const same = alias(sreAlertEvents, "same");
/** This incident and the closed ones of the same check: after a person resolved one, the next failure opens a new incident. */
const sameCheck = (incidentId: SQL) => sql`(SELECT ${incidentId} UNION SELECT other.id
  FROM sre_incident_alerts link JOIN sre_alert_events mine ON mine.id = link.alert_event_id
    JOIN sre_alert_events same ON same.organization_id = mine.organization_id AND same.project_id = mine.project_id AND same.source_type = mine.source_type AND same.source_id = mine.source_id
    JOIN sre_incident_alerts before ON before.alert_event_id = same.id AND before.role = 'trigger'
    JOIN sre_incidents other ON other.id = before.incident_id AND other.project_id = mine.project_id AND other.status = 'resolved'
  WHERE link.incident_id = ${incidentId} AND link.role = 'trigger' AND same.fired_at > now() - interval '1 day' AND ${recoverableTrigger(mine)} AND ${recoverableTrigger(same)})`;

export type LastRun = {
  acknowledgedBy: string | null;
  /** Nobody acknowledged, and the admins were not told at its end: the new run goes on from here. `waiting`: the last step went out and still waits for an answer. */
  goOn: boolean; position: number; nextStepAt: string; waiting: boolean; passedTo: string | null;
};

/** The last run for the same check that paged or was acknowledged. Quiet runs nobody answered say nothing new. None when a person opened the incident again: that pages like a new one. */
export async function lastRun(tx: Executor, runId: string): Promise<LastRun | undefined> {
  const [last] = await tx.execute<LastRun & { stepSent: boolean }>(sql`
    SELECT p.acknowledged_by_user_id AS "acknowledgedBy", p.position - p.first_position AS position, p.next_step_at::text AS "nextStepAt", p.next_step_at > now() AS waiting,
      (p.incident_id = r.incident_id AND p.status IN ('paging', 'resolved') AND p.acknowledged_by_user_id IS NULL AND p.position > p.first_position AND p.steps = r.steps AND p.repeat_count = r.repeat_count
        AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = p.id AND d.kind = 'fallback' AND d.position = p.position)
        AND coalesce(p.ended_at, now()) > r.opened_at - make_interval(secs => ${INCIDENT_REOPEN_WINDOW_MS / 1000})
        AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = r.id)) AS "goOn",
      EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = p.id AND d.position = p.position - 1 AND d.kind = 'page' AND (d.status = 'sent'
        -- Paged again after it went out. Written in the same transaction as the page, so with the same time.
        OR EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = p.incident_id AND t.created_at = d.created_at AND t.event_data->>'again' = 'true'))) AS "stepSent",
      (SELECT CASE WHEN t.event_data->>'state' = 'passed' OR t.event_data->>'passed' = 'true' THEN t.event_data->>'assigneeUserId' END FROM sre_incident_timeline_events t
        WHERE t.incident_id = p.incident_id AND t.created_at >= p.created_at AND t.event_data->>'kind' = 'on_call' AND t.event_data->>'state' IN ('paged', 'passed') ORDER BY t.created_at DESC LIMIT 1) AS "passedTo"
    FROM on_call_runs r JOIN on_call_runs p ON p.organization_id = r.organization_id AND p.project_id = r.project_id AND p.opened_at < r.opened_at AND p.incident_id IN ${sameCheck(sql`r.incident_id`)}
    WHERE r.id = ${runId}::uuid AND (p.position > 0 OR p.acknowledged_by_user_id IS NOT NULL)
      AND (EXISTS (SELECT 1 FROM sre_incidents i WHERE i.id = r.incident_id AND i.created_at = r.opened_at)
        OR EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = r.incident_id AND t.created_at = r.opened_at AND t.actor_type = 'system' AND t.event_data->>'state' = 'reopened'))
    ORDER BY p.opened_at DESC LIMIT 1`);
  if (!last) return;
  const { stepSent, ...rest } = last;
  // Nobody got the last step, so it is taken again.
  return stepSent || rest.position === 0 ? rest : { ...rest, position: rest.position - 1, waiting: false };
}

/** Until when this person, who acknowledged the last time, is not rung for this run. Null: ring now. */
export async function quietUntil(runId: string, userId: string, executor: Executor = db): Promise<Date | null> {
  const [row] = await executor.execute<{ until: string }>(sql`
    SELECT (last.sent_at + ${QUIET})::text AS until
    FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id
      CROSS JOIN LATERAL (SELECT d.sent_at, d.severity FROM on_call_deliveries d JOIN on_call_runs p ON p.id = d.run_id
        WHERE d.organization_id = r.organization_id AND d.project_id = r.project_id AND d.user_id = ${userId}::uuid AND d.kind = 'page' AND d.method <> 'call' AND d.position IS NOT NULL AND d.status = 'sent' AND d.sent_at > clock_timestamp() - ${QUIET}
          AND p.incident_id IN ${sameCheck(sql`r.incident_id`)} ORDER BY d.sent_at DESC LIMIT 1) last
    WHERE r.id = ${runId}::uuid AND r.position = 0 AND i.severity >= last.severity
      AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = r.id AND d.kind = 'page' AND d.position IS NULL
        AND (d.status IN ('failed', 'cancelled') OR (d.status = 'pending' AND d.created_at < now() - ${UPDATE_WAIT}) OR i.severity < d.severity))`);
  return row ? new Date(row.until) : null;
}

/** "The check is unstable: it failed 3 times in the last hour." Empty for one failure. Never holds up a page. */
export async function unstableText(incidentIds: string[]): Promise<Map<string, string>> {
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      return tx.execute<{ id: string; times: number }>(sql`
      SELECT id, (SELECT count(*)::int FROM (
        SELECT i.created_at FROM sre_incidents i WHERE i.id IN ${sameCheck(sql`asked.id`)}
        UNION ALL SELECT t.created_at FROM sre_incident_timeline_events t WHERE t.incident_id IN ${sameCheck(sql`asked.id`)} AND t.actor_type = 'system' AND t.event_data->>'state' IN ('reopened', 'failure_returned')
      ) failure WHERE failure.created_at > now() - interval '1 hour') AS times
      FROM unnest(${`{${incidentIds.join(",")}}`}::uuid[]) AS asked(id)`);
    });
    return new Map(rows.filter((row) => row.times > 1).map((row) => [row.id, `The check is unstable: it failed ${row.times} times in the last hour.`]));
  } catch (error) {
    logger.error({ err: error }, "Could not count how often a check failed");
    return new Map();
  }
}
