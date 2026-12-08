-- Alert history now outlives the monitor or job that raised it. Until now alert_history.monitor_id / job_id cascaded,
-- so deleting a monitor or job erased its alerts. They become ON DELETE SET NULL, and the row is owned by a project instead
-- (project_id, cascade), so a project or organization delete still removes its history and no row is left without an owner.
-- The history reader shows a row whose monitor_id and job_id are both NULL as belonging to a deleted monitor or job,
-- under the name stored in "target". NULL ids never collide in the partial claim indexes, and a deleted id is never reused.
-- Fail fast instead of queueing behind a long transaction (see 0050). The foreign keys are added NOT VALID and
-- scripts/db-migrate.js validates them after commit, so no validation scan holds a lock here.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '10min';--> statement-breakpoint
ALTER TABLE "alert_history" ADD COLUMN "project_id" uuid;--> statement-breakpoint
UPDATE "alert_history" ah SET "project_id" = m."project_id" FROM "monitors" m WHERE ah."monitor_id" = m."id";--> statement-breakpoint
UPDATE "alert_history" ah SET "project_id" = j."project_id" FROM "jobs" j WHERE ah."project_id" IS NULL AND ah."job_id" = j."id";--> statement-breakpoint
-- The old check guaranteed a parent monitor or job, and the foreign keys cascaded, so every row resolves above. A row that
-- somehow does not has no owner to show it to, and NOT NULL below would fail the whole migration, so it is removed.
DELETE FROM "alert_history" WHERE "project_id" IS NULL;--> statement-breakpoint
-- migration-safety: allow-destructive issue=#1309
ALTER TABLE "alert_history" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
-- migration-safety: allow-destructive issue=#1309
ALTER TABLE "alert_history" DROP CONSTRAINT IF EXISTS "alert_history_target_required_check";--> statement-breakpoint
-- migration-safety: allow-destructive issue=#1309
ALTER TABLE "alert_history" DROP CONSTRAINT IF EXISTS "alert_history_monitor_id_monitors_id_fk";--> statement-breakpoint
-- migration-safety: allow-destructive issue=#1309
ALTER TABLE "alert_history" DROP CONSTRAINT IF EXISTS "alert_history_job_id_jobs_id_fk";--> statement-breakpoint
CREATE INDEX "alert_history_project_sent_idx" ON "alert_history" USING btree ("project_id","sent_at" DESC NULLS FIRST);--> statement-breakpoint
ALTER TABLE "alert_history" ADD CONSTRAINT "alert_history_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "alert_history" ADD CONSTRAINT "alert_history_monitor_id_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitors"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "alert_history" ADD CONSTRAINT "alert_history_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
-- The owner always comes from the monitor or job, overriding any supplied value, so a writer bug cannot file an alert in
-- another project. This also keeps inserts from a worker built before this migration (no project_id) working.
CREATE OR REPLACE FUNCTION alert_history_fill_project() RETURNS trigger AS $$
BEGIN
  IF NEW.monitor_id IS NOT NULL THEN
    NEW.project_id := (SELECT project_id FROM public.monitors WHERE id = NEW.monitor_id);
  ELSIF NEW.job_id IS NOT NULL THEN
    NEW.project_id := (SELECT project_id FROM public.jobs WHERE id = NEW.job_id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER alert_history_fill_project BEFORE INSERT ON alert_history FOR EACH ROW EXECUTE FUNCTION alert_history_fill_project();
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
