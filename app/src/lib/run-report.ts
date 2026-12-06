import { sql } from "drizzle-orm";
import { reports, runs } from "@/db/schema";

/** Every report entity type a run's report can be stored under (a single-test run's report is keyed by the run id). */
export const RUN_REPORT_ENTITY_TYPES: ("job" | "k6_job" | "test" | "k6_test")[] = ["job", "k6_job", "test", "k6_test"];

/** A run has a report only when its row holds a stored location; a failed upload leaves `s3_url` null. */
export const runHasReport = (s3Url: string | null | undefined): boolean => Boolean(s3Url);

/** `runHasReport` as a select expression, for queries that do not join the report. */
export const runHasReportSql = () =>
  sql<boolean>`exists(select 1 from ${reports} where ${reports.entityId} = ${runs.id}::text and ${reports.entityType} in (${sql.join(RUN_REPORT_ENTITY_TYPES.map((t) => sql`${t}`), sql`, `)}) and ${reports.s3Url} is not null)`;
