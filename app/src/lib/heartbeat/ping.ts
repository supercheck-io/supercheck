import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { monitors } from "@/db/schema";
import { heartbeatGraceMinutes, heartbeatSchedule, heartbeatScheduleKey } from "./state";
import { nextDueAfterPing } from "./schedule";
import { notInPendingOrganization } from "@/lib/deletion/visibility";

export type HeartbeatPingKind = "ping" | "start" | "fail";

/** Cron monitors: the next due time after a ping now (a read before the single UPDATE; a concurrent edit is caught by the `dueFor` key), computed from the stored schedule (null for interval monitors). */
export async function cronDueFor(tokenHash: string) {
  const [row] = await db
    .select({ frequencyMinutes: monitors.frequencyMinutes, config: monitors.config })
    .from(monitors)
    .where(and(eq(monitors.heartbeatTokenHash, tokenHash), eq(monitors.type, "heartbeat"), eq(monitors.enabled, true), isNull(monitors.deletingAt), notInPendingOrganization(monitors.organizationId)))
    .limit(1);
  const schedule = row ? heartbeatSchedule(row.config) : null;
  const due = row && schedule ? nextDueAfterPing(schedule, Date.now(), heartbeatGraceMinutes(row)) : null;
  return schedule && due ? { ...due, dueFor: heartbeatScheduleKey(schedule) } : null;
}

/**
 * Records one ping with a single UPDATE (after the cron read above). The new state is an expression on the row's current
 * value (no read-modify-write), so a concurrent ping, sweep or monitor edit cannot lose it.
 * Paused, disabled, deleting and pending-deletion monitors match no row and change nothing.
 * Returns whether a monitor matched (for tests only; callers must answer the same either way).
 */
export async function recordHeartbeatPing(
  tokenHash: string,
  kind: HeartbeatPingKind,
  userAgent: string | null,
  /** From `/<code>`; already validated as an integer 0-255 by the route. */
  exitCode?: number,
): Promise<boolean> {
  const ua = userAgent ? userAgent.slice(0, 120) : null;
  const due = kind === "start" ? null : await cronDueFor(tokenHash);
  const patch =
    kind === "start"
      ? sql`jsonb_build_object('lastStartAt', to_jsonb(now()))`
      : sql`jsonb_strip_nulls(jsonb_build_object(
          'lastPingAt', to_jsonb(now()),
          'lastPingKind', ${kind}::text,
          'pingSeq', coalesce((m.heartbeat_state->>'pingSeq')::bigint, 0) + 1,
          'lastUserAgent', ${ua}::text,
          'lastExitCode', ${exitCode ?? null}::int,
          'nextDueAt', ${due ? new Date(due.nextDueAt).toISOString() : null}::text,
          'dueFor', ${due?.dueFor ?? null}::text,
          'dueGapMs', ${due?.dueGapMs ?? null}::bigint
        ))${
          kind === "fail"
            ? sql` || jsonb_build_object(
                'failSeq', coalesce((m.heartbeat_state->>'failSeq')::bigint, 0) + 1,
                'lastFailAt', to_jsonb(now())
              )`
            : sql``
        }`;
  const rows = await db.execute(sql`
    UPDATE monitors AS m
    SET heartbeat_state = ${kind === "start" ? sql`coalesce(m.heartbeat_state, '{}'::jsonb)` : sql`coalesce(m.heartbeat_state, '{}'::jsonb) - '{lastExitCode,nextDueAt,dueFor,dueGapMs}'::text[]`} || ${patch}
      ${kind === "start" ? sql`` : sql`, last_check_at = now()`}
    WHERE m.heartbeat_token_hash = ${tokenHash}
      AND m.type = 'heartbeat'
      AND m.enabled = true
      AND m.status <> 'paused'
      AND m.deleting_at IS NULL
      AND ${notInPendingOrganization(sql`m.organization_id`)}
    RETURNING m.id
  `);
  return rows.length > 0;
}
