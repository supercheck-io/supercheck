ALTER TABLE "organization" ADD COLUMN "on_call_ending_notified_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "max_on_call_schedules" integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "max_escalation_policies" integer DEFAULT 0;--> statement-breakpoint
-- Plus has one of each; Pro and self-hosted have no plan limit. Any plan added later starts at 0.
UPDATE "plan_limits" SET "max_on_call_schedules" = 1, "max_escalation_policies" = 1 WHERE "plan" = 'plus';--> statement-breakpoint
UPDATE "plan_limits" SET "max_on_call_schedules" = NULL, "max_escalation_policies" = NULL WHERE "plan" IN ('pro', 'unlimited');
