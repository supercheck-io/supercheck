-- supercheck:no-transaction
-- One real result per region per check cycle, so a job delivered to two workers stores a single row. Synthetic deadline
-- rows are excluded (a late real result still lands beside them). Built CONCURRENTLY so result writes are not blocked;
-- the runner executes this file outside its migration transaction.
-- Duplicates already stored would fail the build: delete all but the newest of each group first. The newest is the row
-- the runtime already reads as current state (alert counters, outage key), so alert bookkeeping is unchanged. A deleted
-- duplicate's own report (test_execution_id) is the orphan of a second, redundant execution of the same check. If the
-- build still fails (a duplicate lands between the DELETE and the index), the runner retries this whole file on the
-- next deploy; until then workers behave as before the index (a duplicate can be stored, never lost).
DELETE FROM "monitor_results" r USING (
  SELECT "id", row_number() OVER (PARTITION BY "monitor_id", "execution_group_id", "location" ORDER BY "checked_at" DESC, "id" DESC) AS rn
  FROM "monitor_results"
  WHERE "execution_group_id" IS NOT NULL AND "details"->>'synthetic' IS DISTINCT FROM 'true'
) d WHERE r."id" = d."id" AND d.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "monitor_results_group_location_uidx" ON "monitor_results" USING btree ("monitor_id","execution_group_id","location") WHERE "monitor_results"."execution_group_id" IS NOT NULL AND "monitor_results"."details"->>'synthetic' IS DISTINCT FROM 'true';
