-- supercheck:no-transaction
-- Test and job names become unique per project, trimmed and case-insensitively (a job being deleted frees its name),
-- so two saves in the same instant can no longer both pass the app's duplicate-name check. Writes map the violation
-- to the same friendly error. The build fails if duplicates exist, so none must be present before this deploys.
-- Built CONCURRENTLY so writes are not blocked; the runner executes this file outside its migration transaction.
-- A failed build leaves an INVALID index of the same name: drop it before retrying.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "tests_project_lower_title_idx" ON "tests" USING btree ("project_id",lower(btrim("title")));--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "jobs_project_lower_name_idx" ON "jobs" USING btree ("project_id",lower(btrim("name"))) WHERE deleting_at IS NULL;
