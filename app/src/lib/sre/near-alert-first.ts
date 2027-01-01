import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/** Alerts, status changes and failed checks and runs are stored with at least this confidence. */
export const NOTABLE_CONFIDENCE = 0.85;

/** Whether evidence is about the problem: everything but passes. The severity alone does not tell, as an alert can be sev4 like a pass. */
export const isNotable = (item: { severity: string | null; confidence: number }) => item.severity !== "sev4" || item.confidence >= NOTABLE_CONFIDENCE;

/** Row order for evidence: failures and status changes nearest the alert, then the newest rows. Later passes must not push out what the alert was about. */
export const nearAlertFirst = (notable: SQL | undefined, at: SQL | AnyColumn, alertAt: SQL): SQL[] => [
  sql`(${notable}) is true desc`,
  sql`case when ${notable} then abs(extract(epoch from (${at} - ${alertAt}))) end`,
  sql`${at} desc nulls last`,
];
