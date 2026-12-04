-- Forward-only. Apply before deploying the app; older app versions ignore the column.
-- No backfill: existing rows keep a NULL key, so the unique index cannot fail on pre-existing duplicates.
ALTER TABLE "sre_incidents" ADD COLUMN IF NOT EXISTS "open_source_key" varchar(80);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sre_incidents_open_source_key_unique_idx" ON "sre_incidents" USING btree ("open_source_key") WHERE open_source_key IS NOT NULL AND status <> 'resolved';
