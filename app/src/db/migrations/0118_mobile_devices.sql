CREATE TABLE "mobile_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" varchar(12) NOT NULL,
	"event" varchar(32) NOT NULL,
	"target_id" uuid NOT NULL,
	"title" varchar(200) NOT NULL,
	"body" text NOT NULL,
	"severity" varchar(10),
	"dedupe_key" varchar(200) NOT NULL,
	"pushed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mobile_alerts_kind_check" CHECK (kind IN ('incident', 'job', 'monitor'))
);
--> statement-breakpoint
CREATE TABLE "mobile_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"alert_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"claim" uuid,
	"lease_until" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"ticket_id" text,
	"token_hash" text
);
--> statement-breakpoint
CREATE TABLE "mobile_devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"name" varchar(80) NOT NULL,
	"platform" varchar(10) NOT NULL,
	"app_version" varchar(32),
	"push_token" varchar(200),
	"break_through" boolean DEFAULT true NOT NULL,
	"critical_allowed" boolean DEFAULT false NOT NULL,
	"job_failures" boolean DEFAULT true NOT NULL,
	"hide_details" boolean DEFAULT false NOT NULL,
	"quiet_hours" boolean DEFAULT false NOT NULL,
	"quiet_start" smallint DEFAULT 1320 NOT NULL,
	"quiet_end" smallint DEFAULT 420 NOT NULL,
	"timezone" varchar(64) DEFAULT 'UTC' NOT NULL,
	"project_levels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_push_at" timestamp with time zone,
	"sign_out_warned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mobile_devices_platform_check" CHECK (platform IN ('ios', 'android')),
	CONSTRAINT "mobile_devices_quiet_check" CHECK (quiet_start BETWEEN 0 AND 1439 AND quiet_end BETWEEN 0 AND 1439)
);
--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD COLUMN "ring_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mobile_alerts" ADD CONSTRAINT "mobile_alerts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_alerts" ADD CONSTRAINT "mobile_alerts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_deliveries" ADD CONSTRAINT "mobile_deliveries_alert_id_mobile_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."mobile_alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_deliveries" ADD CONSTRAINT "mobile_deliveries_device_id_mobile_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."mobile_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_alerts_user_dedupe_uidx" ON "mobile_alerts" USING btree ("user_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "mobile_alerts_user_created_idx" ON "mobile_alerts" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "mobile_alerts_project_id_idx" ON "mobile_alerts" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "mobile_alerts_created_at_idx" ON "mobile_alerts" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_deliveries_alert_device_uidx" ON "mobile_deliveries" USING btree ("alert_id","device_id");--> statement-breakpoint
CREATE INDEX "mobile_deliveries_device_idx" ON "mobile_deliveries" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "mobile_deliveries_receipts_idx" ON "mobile_deliveries" USING btree ("sent_at") WHERE ticket_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "mobile_devices_user_id_idx" ON "mobile_devices" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_devices_session_id_uidx" ON "mobile_devices" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_devices_push_token_uidx" ON "mobile_devices" USING btree ("push_token");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_ring_idx" ON "on_call_deliveries" USING btree ("ring_at") WHERE ring_at IS NOT NULL;