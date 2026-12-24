import { sql } from "drizzle-orm";

import { sreIncidents, sreIncidentTimelineEvents } from "@/db/schema";
import { createLogger } from "@/lib/logger/index";
import { sreBillingErrorMessage } from "@/lib/sre/billing-error-messages";
import { db } from "@/utils/db";

const logger = createLogger({ module: "sre-triage-skipped" }) as {
  warn: (data: unknown, message?: string) => void;
};

type TriageSkipReason = "daily_limit" | "daily_limit_unavailable" | "triage_billing" | "ai_not_configured" | "org_concurrency_limit";

const TRIAGE_SKIP_MESSAGES: Record<TriageSkipReason, string> = {
  daily_limit: "Daily AI usage limit reached for the organization. It resets at 00:00 UTC.",
  daily_limit_unavailable: "The AI usage limit could not be checked. Run an investigation by hand.",
  triage_billing: sreBillingErrorMessage(""),
  ai_not_configured: "No AI provider is configured.",
  org_concurrency_limit: "Too many AI runs were in progress for the organization. Run an investigation by hand.",
};

/**
 * Automatic triage will not run for this incident (a limit, billing or configuration): leave one trace on the
 * timeline, so "AI suppressed" is told apart from "automation off". Once per incident: later alerts joining it
 * repeat the same skip. Best effort: returns false when the write failed, for a caller that can try again.
 * `blockedSince` is when a deferred job started waiting: an incident reopened after that is in a new open period,
 * which the reopening alert's own job decides, so nothing is written.
 */
export async function recordTriageSkipped(
  incidentId: string,
  reason: TriageSkipReason,
  { message, blockedSince }: { message?: string; blockedSince?: Date } = {},
): Promise<boolean> {
  const eventData = { state: "triage_skipped", reason, comment: message ?? TRIAGE_SKIP_MESSAGES[reason] };
  // Raw sql fragments are not type-mapped: pass an explicit timestamptz, never a Date.
  const samePeriod = blockedSince
    ? sql`and (i.reopened_at is null or i.reopened_at <= ${blockedSince.toISOString()}::timestamptz)`
    : sql``;
  try {
    // One statement under a per-incident lock, so two replicas cannot both write it; a reopened incident's new open
    // period gets its own entry.
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`triage-skipped:${incidentId}`}))`);
      await tx.execute(sql`
        insert into ${sreIncidentTimelineEvents} (id, incident_id, event_type, event_data, actor_type, created_at)
        select uuidv7(), i.id, 'state_change', ${JSON.stringify(eventData)}::jsonb, 'system', now()
        from ${sreIncidents} i
        where i.id = ${incidentId}
          ${samePeriod}
          and not exists (
            select 1 from ${sreIncidentTimelineEvents} e
            where e.incident_id = i.id
              and e.event_type = 'state_change'
              and e.event_data->>'state' = 'triage_skipped'
              and e.created_at >= coalesce(i.reopened_at, i.created_at)
          )`);
    });
    return true;
  } catch (error) {
    logger.warn({ error, incidentId }, "Triage-skipped timeline write failed");
    return false;
  }
}

/**
 * The same trace when the project's automatic investigation was refused and nothing will try again. Other reasons
 * (switched off, already investigated, not open) need no notice.
 */
export async function recordAutoInvestigationRefused(incidentId: string, reason: string | undefined): Promise<void> {
  switch (reason) {
    case "daily_limit":
    case "daily_limit_unavailable":
    case "ai_not_configured":
    case "org_concurrency_limit":
      await recordTriageSkipped(incidentId, reason);
      break;
    case "billing":
    case "subscription_required":
      await recordTriageSkipped(incidentId, "triage_billing", {
        message: sreBillingErrorMessage(reason === "subscription_required" ? reason : ""),
      });
  }
}
