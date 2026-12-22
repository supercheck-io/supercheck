-- supercheck:no-transaction
-- Newest runs of a project in the runs list's order (start time, else creation time, then id), so a page is read from
-- the index instead of sorting every run of the project. And the dashboard's 24h response times answered from an index
-- instead of the wide monitor_results rows. Built CONCURRENTLY so run and result writes are not blocked; the runner
-- executes this file outside its migration transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "runs_project_recent_idx" ON "runs" USING btree ("project_id",(coalesce("started_at", "created_at")) DESC,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "monitor_results_monitor_checked_stats_idx" ON "monitor_results" USING btree ("monitor_id","checked_at","is_up","response_time_ms");
