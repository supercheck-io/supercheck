-- The Free plan: one more plan_limits row, and what it changed on resources it keeps running.
-- migration-safety: allow-destructive issue=#1637
ALTER TABLE "trial_suspensions" DROP CONSTRAINT "trial_suspensions_type_check";--> statement-breakpoint
-- migration-safety: allow-destructive issue=#1637
ALTER TABLE "plan_limits" DROP CONSTRAINT IF EXISTS "plan_limits_plan_check";--> statement-breakpoint
ALTER TABLE "trial_suspensions" ADD COLUMN "previous_settings" jsonb;--> statement-breakpoint
ALTER TABLE "trial_suspensions" ADD CONSTRAINT "trial_suspensions_type_check" CHECK ("resource_type" IN ('monitor', 'status_page', 'monitor_settings', 'status_page_domain')) NOT VALID;--> statement-breakpoint
ALTER TABLE "trial_suspensions" VALIDATE CONSTRAINT "trial_suspensions_type_check";--> statement-breakpoint
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_plan_check" CHECK ("plan" IN ('free', 'plus', 'pro', 'unlimited')) NOT VALID;--> statement-breakpoint
INSERT INTO "plan_limits" (
  id, plan, max_monitors, min_check_interval_minutes, playwright_minutes_included, k6_vu_minutes_included,
  ai_credits_included, sre_investigation_units_included, default_spending_limit_cents, running_capacity, queued_capacity,
  max_team_members, max_organizations, max_projects, max_status_pages, max_status_page_subscribers, custom_domains,
  data_retention_days, aggregated_data_retention_days, job_data_retention_days
) VALUES (gen_random_uuid(), 'free', 3, 5, 0, 0, 0, 0, NULL, 0, 0, 1, 1, 1, 1, 50, false, 7, 30, 30)
ON CONFLICT DO NOTHING;
