-- A deploy reference names one deploy per environment: the same commit can go to production and staging.
-- Transactional on purpose: the deploy upsert needs the new index, so a failed build must stop the migration rather
-- than be retried later. The table is small and swept by retention. `environment` is NOT NULL, so there is no NULL case.
CREATE UNIQUE INDEX IF NOT EXISTS "sre_service_deployments_service_source_ref_env_unique_idx" ON "sre_service_deployments" USING btree ("service_id","source_ref","environment") WHERE source_ref IS NOT NULL;--> statement-breakpoint
-- migration-safety: allow-destructive issue=#736
DROP INDEX IF EXISTS "sre_service_deployments_service_source_ref_unique_idx";
