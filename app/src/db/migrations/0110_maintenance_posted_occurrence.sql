ALTER TABLE "maintenance_window_status_pages" ADD COLUMN "posted_occurrence_starts_at" timestamp with time zone;--> statement-breakpoint
-- Record upcoming posts that already exist, so deleting one right after the upgrade does not post it again.
UPDATE "maintenance_window_status_pages" p SET "posted_occurrence_starts_at" = w."occurrence_starts_at"
FROM "maintenance_windows" w
WHERE w."id" = p."window_id"
  AND w."cancelled_at" IS NULL AND w."completed_at" IS NULL AND w."occurrence_starts_at" > now()
  AND EXISTS (
    SELECT 1 FROM "incidents" i
    WHERE i."maintenance_window_id" = w."id" AND i."status_page_id" = p."status_page_id" AND i."scheduled_for" = w."occurrence_starts_at"
  );
