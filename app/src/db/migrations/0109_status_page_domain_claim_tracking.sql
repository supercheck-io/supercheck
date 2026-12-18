ALTER TABLE "status_pages" ADD COLUMN "custom_domain_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "custom_domain_missing_proof_checks" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Existing claims start their expiry clock at their last edit, so they cannot be renewed forever.
UPDATE "status_pages" SET "custom_domain_claimed_at" = "updated_at" WHERE "custom_domain" IS NOT NULL AND "custom_domain_claimed_at" IS NULL;
