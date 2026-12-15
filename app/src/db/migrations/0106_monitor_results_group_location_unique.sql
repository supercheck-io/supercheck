-- supercheck:no-transaction
-- One real result per region per check cycle, so a job delivered to two workers stores a single row. Synthetic deadline
-- rows and the error row of a job that failed for good are excluded (a late real result still lands beside them).
-- Built CONCURRENTLY so result writes are not blocked; the runner executes this file outside its migration transaction.
-- Duplicates already stored would fail the build: delete all but the newest of each group first. The newest is the row
-- the runtime already reads as current state (alert counters, outage key), so alert bookkeeping is unchanged. Groups of
-- a cycle that is closed but not yet notified are left alone: its alert reads the exact rows the closure observed.
-- A deleted duplicate's own report (test_execution_id) is the orphan of a second, redundant execution of the same check.
-- If the build still fails (a duplicate lands between the DELETE and the index), the runner retries this whole file on
-- the next deploy; until then workers behave as before the index (a duplicate can be stored, never lost).
-- A failed concurrent build leaves an INVALID index of this name that IF NOT EXISTS would then skip: clear it so the retry builds.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'monitor_results_group_location_uidx' AND NOT i.indisvalid) THEN
    DROP INDEX "monitor_results_group_location_uidx";
  END IF;
END $$;--> statement-breakpoint
DELETE FROM "monitor_results" r USING (
  SELECT "id", row_number() OVER (PARTITION BY "monitor_id", "execution_group_id", "location" ORDER BY "checked_at" DESC, "id" DESC) AS rn
  FROM "monitor_results" m
  WHERE "execution_group_id" IS NOT NULL
    AND "details"->>'synthetic' IS DISTINCT FROM 'true'
    AND "details"->>'workerFailure' IS DISTINCT FROM 'true'
    AND NOT EXISTS (
      SELECT 1 FROM "monitor_cycles" c
      WHERE c."id" = m."execution_group_id" AND c."status" = 'closed' AND c."notified_at" IS NULL
    )
) d WHERE r."id" = d."id" AND d.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "monitor_results_group_location_uidx" ON "monitor_results" USING btree ("monitor_id","execution_group_id","location") WHERE "monitor_results"."execution_group_id" IS NOT NULL AND "monitor_results"."details"->>'synthetic' IS DISTINCT FROM 'true' AND "monitor_results"."details"->>'workerFailure' IS DISTINCT FROM 'true';
