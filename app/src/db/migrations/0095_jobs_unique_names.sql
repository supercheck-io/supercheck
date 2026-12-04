-- supercheck:no-transaction
-- Job names become unique per project, trimmed and case-insensitively; a job being deleted frees its name. Separate
-- from the tests index so one failing build never blocks the other. Built CONCURRENTLY so writes are not blocked.
-- If the app's duplicate-name check was missing for a while, duplicates may exist. Then this build fails, the deploy logs
-- "Deferred migration 0095_jobs_unique_names.sql failed ... jobs_project_lower_name_idx" and retries on the next deploy
-- until you rename the duplicates yourself (nothing is renamed here). List them (read-only, no names shown):
--   SELECT project_id, count(*) FROM jobs WHERE deleting_at IS NULL GROUP BY project_id, lower(normalize(btrim(name, E' \t\r\n'), NFC)) HAVING count(*) > 1;
-- The runner drops an INVALID index left by a failed build before each retry.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "jobs_project_lower_name_idx" ON "jobs" USING btree ("project_id",lower(normalize(btrim("name", E' \t\r\n'), NFC))) WHERE deleting_at IS NULL;
