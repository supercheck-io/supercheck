ALTER TABLE "sre_service_deployments" ADD COLUMN "environment" varchar(50) DEFAULT 'production' NOT NULL;--> statement-breakpoint
ALTER TABLE "sre_service_deployments" ADD COLUMN "version" varchar(128);--> statement-breakpoint
ALTER TABLE "sre_service_deployments" ADD COLUMN "status" varchar(20) DEFAULT 'succeeded' NOT NULL;--> statement-breakpoint
ALTER TABLE "sre_service_deployments" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "sre_service_deployments_deployed_at_idx" ON "sre_service_deployments" USING btree ("deployed_at");--> statement-breakpoint
-- Older rows may repeat a (service_id, source_ref) pair; keep the ref on the newest row only so the unique index can build.
UPDATE "sre_service_deployments" d SET "source_ref" = NULL FROM "sre_service_deployments" newer WHERE d."source_ref" IS NOT NULL AND newer."service_id" = d."service_id" AND newer."source_ref" = d."source_ref" AND (newer."created_at", newer."id") > (d."created_at", d."id");--> statement-breakpoint
CREATE UNIQUE INDEX "sre_service_deployments_service_source_ref_unique_idx" ON "sre_service_deployments" USING btree ("service_id","source_ref") WHERE source_ref IS NOT NULL;--> statement-breakpoint
ALTER TABLE "sre_service_deployments" ADD CONSTRAINT "sre_service_deployments_status_check" CHECK ("sre_service_deployments"."status" IN ('in_progress', 'succeeded', 'failed', 'rolled_back'));--> statement-breakpoint
ALTER TABLE "sre_service_deployments" ADD CONSTRAINT "sre_service_deployments_finished_after_start_check" CHECK ("sre_service_deployments"."finished_at" IS NULL OR "sre_service_deployments"."finished_at" >= "sre_service_deployments"."deployed_at");