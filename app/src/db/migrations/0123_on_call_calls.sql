CREATE TABLE "on_call_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid,
	"delivery_id" uuid,
	"kind" varchar(10) NOT NULL,
	"number_hash" varchar(64),
	"token_hash" varchar(64) NOT NULL,
	"incidents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refused" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "on_call_calls_kind_check" CHECK ("on_call_calls"."kind" IN ('page', 'test', 'verify'))
);
--> statement-breakpoint
CREATE TABLE "on_call_phone_numbers" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"number" jsonb NOT NULL,
	"last_digits" varchar(2) NOT NULL,
	"verified_at" timestamp with time zone,
	"code_hash" varchar(64),
	"code_expires_at" timestamp with time zone,
	"code_attempts" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Replaced below by one that also allows calls.
-- migration-safety: allow-destructive issue=#1631
ALTER TABLE "on_call_deliveries" DROP CONSTRAINT "on_call_deliveries_method_check";--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "on_call_calls_used_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "escalation_policies" ADD COLUMN "call_unanswered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD COLUMN "call_id" varchar(64);--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD COLUMN "call_result" varchar(15);--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD COLUMN "call_unanswered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "max_on_call_calls" integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE "on_call_calls" ADD CONSTRAINT "on_call_calls_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_calls" ADD CONSTRAINT "on_call_calls_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_calls" ADD CONSTRAINT "on_call_calls_delivery_id_on_call_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."on_call_deliveries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_phone_numbers" ADD CONSTRAINT "on_call_phone_numbers_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "on_call_calls_token_hash_unique_idx" ON "on_call_calls" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "on_call_calls_organization_started_at_idx" ON "on_call_calls" USING btree ("organization_id","started_at");--> statement-breakpoint
CREATE INDEX "on_call_calls_user_started_at_idx" ON "on_call_calls" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "on_call_calls_number_started_at_idx" ON "on_call_calls" USING btree ("number_hash","started_at");--> statement-breakpoint
CREATE INDEX "on_call_calls_started_at_idx" ON "on_call_calls" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "on_call_calls_delivery_id_idx" ON "on_call_calls" USING btree ("delivery_id");--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_call_result_check" CHECK ("on_call_deliveries"."call_result" IN ('answered', 'not_answered', 'failed', 'acknowledged', 'limit', 'plan'));--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_method_check" CHECK ("on_call_deliveries"."method" IN ('email', 'push', 'chat', 'call'));--> statement-breakpoint
-- Calls are part of Pro. The free trial and Plus have none, and self-hosted has no limit. Any plan added later starts at 0.
UPDATE "plan_limits" SET "max_on_call_calls" = 100 WHERE "plan" = 'pro';--> statement-breakpoint
UPDATE "plan_limits" SET "max_on_call_calls" = NULL WHERE "plan" = 'unlimited';
