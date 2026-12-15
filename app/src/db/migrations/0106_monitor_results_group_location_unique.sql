-- supercheck:no-transaction
-- One real result per region per check cycle, so a job delivered to two workers stores a single row. Synthetic deadline
-- rows are excluded (a late real result still lands beside them). Built CONCURRENTLY so result writes are not blocked;
-- the runner executes this file outside its migration transaction.
-- Duplicates already stored would fail the build: keep the earliest row of each group and delete the rest first.
DELETE FROM "monitor_results" r USING (
  SELECT "id", row_number() OVER (PARTITION BY "monitor_id", "execution_group_id", "location" ORDER BY "checked_at", "id") AS rn
  FROM "monitor_results"
  WHERE "execution_group_id" IS NOT NULL AND "details"->>'synthetic' IS DISTINCT FROM 'true'
) d WHERE r."id" = d."id" AND d.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "monitor_results_group_location_uidx" ON "monitor_results" USING btree ("monitor_id","execution_group_id","location") WHERE "monitor_results"."execution_group_id" IS NOT NULL AND "monitor_results"."details"->>'synthetic' IS DISTINCT FROM 'true';
