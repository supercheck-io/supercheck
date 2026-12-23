import { and, asc, eq, exists, gte, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { monitorIncidentSignals, monitors } from "@/db/schema";
import { liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { createLogger } from "@/lib/logger/index";
import { enqueueSreSourceFailure, enqueueSreSourceRecovery } from "@/sre/lib/background-alert-triage-queue";
import { db } from "@/utils/db";

const logger = createLogger({ module: "sre-signal-relay" }) as {
  error: (data: unknown, message?: string) => void;
};

// Signals queued per tick.
const SIGNAL_BATCH = 200;
// Older signals are left alone, like every other branch of the incident sweep, and purged by age.
const SIGNAL_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
// How long a relayed failure is given to reach its incident before the sweep signals the failure itself.
const SIGNAL_SETTLE_MS = 5 * 60 * 1000;

/**
 * Queues the failures and recoveries the monitor-control process wrote to its outbox, oldest first, with the job ids the
 * regional worker would use. A row is stamped only once its job is queued, so an outage of Redis or the app loses nothing;
 * a crash in between queues the same job id again. Unlike the state-based branches it sees every signal: an outage that
 * ended before this tick, a recovery an incident only notes, and each reminder.
 */
export async function relayControlPlaneSignals(now = new Date(), deadline = Infinity): Promise<number> {
  const signals = await db
    .select()
    .from(monitorIncidentSignals)
    .where(
      and(
        isNull(monitorIncidentSignals.processedAt),
        gte(monitorIncidentSignals.createdAt, new Date(now.getTime() - SIGNAL_MAX_AGE_MS)),
        exists(db.select({ id: monitors.id }).from(monitors).where(and(eq(monitors.id, monitorIncidentSignals.monitorId), liveMonitor()))),
        notInPendingOrganization(sql`(select org_m.organization_id from ${monitors} org_m where org_m.id = ${monitorIncidentSignals.monitorId})`),
      ),
    )
    .orderBy(asc(monitorIncidentSignals.observedAt), asc(monitorIncidentSignals.createdAt), asc(monitorIncidentSignals.id))
    .limit(SIGNAL_BATCH);
  let count = 0;
  for (const signal of signals) {
    if (Date.now() > deadline) break;
    try {
      const source = { sourceType: "monitor" as const, sourceId: signal.monitorId };
      if (signal.kind === "failure") {
        await enqueueSreSourceFailure({
          ...source,
          type: "monitor_failure",
          message: signal.message ?? "Monitor is down",
          firedAt: signal.observedAt.toISOString(),
        });
      } else {
        await enqueueSreSourceRecovery({ ...source, recoveredAt: signal.observedAt.toISOString() });
      }
      await db.update(monitorIncidentSignals).set({ processedAt: new Date() }).where(eq(monitorIncidentSignals.id, signal.id));
      count++;
    } catch (error) {
      // Redis or the database is down: stop here, so a recovery never overtakes the failure before it.
      logger.error({ error, sourceId: signal.monitorId }, "Control-plane signal relay stopped");
      break;
    }
  }
  return count;
}

/**
 * For a query on `monitors`: a failure the control plane signalled is still waiting for the relay, or was queued in the
 * last few minutes, so its own job must reach the incident first. `since` limits it to failures from then on.
 */
export const failureSignalInFlight = (now: Date, since?: SQLWrapper): SQL =>
  sql`exists (select 1 from ${monitorIncidentSignals} s
    where s.monitor_id = ${monitors.id} and s.kind = 'failure'
      ${since ? sql`and s.observed_at >= ${since}` : sql``}
      and s.created_at >= ${new Date(now.getTime() - SIGNAL_MAX_AGE_MS).toISOString()}::timestamptz
      and (s.processed_at is null or s.processed_at >= ${new Date(now.getTime() - SIGNAL_SETTLE_MS).toISOString()}::timestamptz))`;
