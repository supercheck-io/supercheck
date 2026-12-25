import { sql, type SQL } from "drizzle-orm";

/**
 * True while the incident of run `r` still needs someone, in the open period the run belongs to. An exhausted run
 * counts: its message to the admins may still be on its way.
 */
export const stillNeeded = sql.raw(`(i.status <> 'resolved' AND i.acknowledged_at IS NULL AND i.renotify_stopped_at IS NULL
  AND coalesce(i.reopened_at, i.created_at) = r.opened_at AND r.status IN ('paging', 'exhausted')
  AND o.on_call_enabled_at IS NOT NULL AND o.deletion_requested_at IS NULL)`);

export const runStillNeeded = (runId: SQL) => sql`EXISTS (
  SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
  WHERE r.id = ${runId} AND ${stillNeeded})`;
