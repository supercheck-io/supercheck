-- On-call schedules now belong to the organization, so every project can use them, and on-call is always on.
-- Both dropped columns come from 0115, which was never in a release, so no running version reads them.
-- Names were unique per project until now.
UPDATE "on_call_schedules" s SET "name" = left(s."name", 60) || ' ' || s."id"
  WHERE EXISTS (SELECT 1 FROM "on_call_schedules" o WHERE o."organization_id" = s."organization_id" AND o."name" = s."name" AND o."id" < s."id");--> statement-breakpoint
-- Also drops its foreign key and the unique index on (project_id, name).
-- migration-safety: allow-destructive issue=#1631
ALTER TABLE "on_call_schedules" DROP COLUMN "project_id";--> statement-breakpoint
CREATE UNIQUE INDEX "on_call_schedules_organization_name_unique_idx" ON "on_call_schedules" USING btree ("organization_id","name");--> statement-breakpoint
-- Covered by the unique index above.
-- migration-safety: allow-destructive issue=#1631
DROP INDEX "on_call_schedules_organization_id_idx";--> statement-breakpoint
-- migration-safety: allow-destructive issue=#1631
ALTER TABLE "organization" DROP COLUMN "on_call_enabled_at";--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "on_call_page_severities" text[] DEFAULT '{sev1,sev2}' NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ADD CONSTRAINT "organization_on_call_page_severities_check" CHECK ("organization"."on_call_page_severities" <@ '{sev1,sev2,sev3,sev4}'::text[] AND cardinality("organization"."on_call_page_severities") > 0);--> statement-breakpoint
-- Null now means the organization's default. 0115 gave every project this value without anyone choosing it.
ALTER TABLE "notification_policies" ALTER COLUMN "page_severities" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "notification_policies" ALTER COLUMN "page_severities" DROP NOT NULL;--> statement-breakpoint
UPDATE "notification_policies" SET "page_severities" = NULL WHERE "page_severities" = '{sev1,sev2}';--> statement-breakpoint
-- The table comes from 0115, which was never in a release, so it is empty or small.
-- migration-safety: allow-destructive issue=#1631
ALTER TABLE "on_call_deliveries" DROP CONSTRAINT "on_call_deliveries_kind_check";--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD COLUMN "shift_starts_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "on_call_deliveries_created_at_idx" ON "on_call_deliveries" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_kind_check" CHECK ("on_call_deliveries"."kind" IN ('page', 'fallback', 'shift', 'upcoming', 'removed', 'test'));
