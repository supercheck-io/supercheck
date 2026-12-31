import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/** Row order for evidence: failures and status changes nearest the alert, then the newest rows. Later passes must not push out what the alert was about. */
export const nearAlertFirst = (notable: SQL | undefined, at: SQL | AnyColumn, alertAt: SQL): SQL[] => [
  sql`(${notable}) is true desc`,
  sql`case when ${notable} then abs(extract(epoch from (${at} - ${alertAt}))) end`,
  sql`${at} desc nulls last`,
];
