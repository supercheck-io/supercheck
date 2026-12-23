import { sql, type SQLWrapper } from "drizzle-orm";
import { reports } from "@/db/schema";

/** Every report entity type a run's report can be stored under (a single-test run's report is keyed by the run id). */
export const RUN_REPORT_ENTITY_TYPES: ("job" | "k6_job" | "test" | "k6_test")[] = ["job", "k6_job", "test", "k6_test"];

/** A run has a report only when its row holds a stored location; a failed upload leaves `s3_url` null. */
export const runHasReport = (s3Url: string | null | undefined): boolean => Boolean(s3Url);

/** `runHasReport` as a select expression, for queries that do not join the report. */
// `runId` defaults to the runs table's own id. Qualified by hand: Drizzle drops table names in single-table selects, so `${runs.id}` would render as a bare "id"
// and bind to reports.id inside the subquery, making every run look reportless. A caller that relies on the default selects the runs table under its own name, without an alias.
export const runHasReportSql = (runId: SQLWrapper = sql`"runs"."id"`) =>
  sql<boolean>`exists(select 1 from ${reports} "run_report" where "run_report"."entity_id" = ${runId}::text and "run_report"."entity_type" in (${sql.join(RUN_REPORT_ENTITY_TYPES.map((t) => sql`${t}`), sql`, `)}) and "run_report"."s3_url" is not null)`;
