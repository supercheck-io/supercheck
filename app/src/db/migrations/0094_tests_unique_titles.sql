-- supercheck:no-transaction
-- Test names become unique per project, trimmed and case-insensitively (same normalization as the app's duplicate-name check),
-- so two saves in the same instant can no longer both pass it. Writes map the violation to the same friendly error.
-- Built CONCURRENTLY so writes are not blocked; the runner executes this file outside its migration transaction.
-- Databases from before the app check landed may hold duplicates. Then this build fails, the deploy logs
-- "Deferred migration 0094_tests_unique_titles.sql failed ... tests_project_lower_title_idx" and retries on the next deploy
-- until you rename the duplicates yourself (nothing is renamed here). List them (read-only, no names shown):
--   SELECT project_id, count(*) FROM tests GROUP BY project_id, lower(normalize(btrim(title, E' \t\r\n'), NFC)) HAVING count(*) > 1;
-- The runner drops an INVALID index left by a failed build before each retry.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "tests_project_lower_title_idx" ON "tests" USING btree ("project_id",lower(normalize(btrim("title", E' \t\r\n'), NFC)));
