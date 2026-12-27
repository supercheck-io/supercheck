ALTER TABLE "escalation_policies" ADD COLUMN "ask_again_minutes" smallint;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD COLUMN "ask_again_minutes" smallint;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD COLUMN "ask_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD COLUMN "asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD COLUMN "restarted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD COLUMN "first_position" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "on_call_runs_ask_idx" ON "on_call_runs" USING btree ("ask_at") WHERE ask_at IS NOT NULL;--> statement-breakpoint
ALTER TABLE "escalation_policies" ADD CONSTRAINT "escalation_policies_ask_again_minutes_check" CHECK ("escalation_policies"."ask_again_minutes" IN (30, 60, 120, 240));