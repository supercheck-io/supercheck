-- supercheck:no-transaction
-- The jobs list shows each job's latest run, by start time. This order lets it read one row per job instead of every run
-- the job has. Built CONCURRENTLY so run writes are not blocked; the runner executes this file outside its migration
-- transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "runs_job_started_idx" ON "runs" USING btree ("job_id","started_at" DESC NULLS LAST);
