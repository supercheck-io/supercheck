CREATE TABLE "escalation_policies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"steps" jsonb NOT NULL,
	"repeat_count" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "escalation_policies_steps_check" CHECK (jsonb_array_length("escalation_policies"."steps") BETWEEN 1 AND 5),
	CONSTRAINT "escalation_policies_repeat_count_check" CHECK ("escalation_policies"."repeat_count" BETWEEN 0 AND 5)
);
--> statement-breakpoint
CREATE TABLE "on_call_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" varchar(10) NOT NULL,
	"run_id" uuid,
	"position" smallint,
	"schedule_id" uuid,
	"user_id" uuid,
	"channel_id" uuid,
	"method" varchar(10) NOT NULL,
	"status" varchar(10) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"shift_ends_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "on_call_deliveries_kind_check" CHECK ("on_call_deliveries"."kind" IN ('page', 'fallback', 'shift', 'upcoming', 'test')),
	CONSTRAINT "on_call_deliveries_method_check" CHECK ("on_call_deliveries"."method" IN ('email', 'push', 'chat')),
	CONSTRAINT "on_call_deliveries_status_check" CHECK ("on_call_deliveries"."status" IN ('pending', 'sent', 'failed', 'cancelled', 'nobody'))
);
--> statement-breakpoint
CREATE TABLE "on_call_overrides" (
	"id" uuid PRIMARY KEY NOT NULL,
	"schedule_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "on_call_overrides_range_check" CHECK ("on_call_overrides"."ends_at" > "on_call_overrides"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "on_call_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"policy_id" uuid,
	"steps" jsonb NOT NULL,
	"repeat_count" smallint NOT NULL,
	"status" varchar(15) DEFAULT 'paging' NOT NULL,
	"position" smallint DEFAULT 0 NOT NULL,
	"next_step_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_by_user_id" uuid,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "on_call_runs_status_check" CHECK ("on_call_runs"."status" IN ('paging', 'acknowledged', 'resolved', 'exhausted', 'stopped'))
);
--> statement-breakpoint
CREATE TABLE "on_call_schedule_members" (
	"id" uuid PRIMARY KEY NOT NULL,
	"schedule_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"position" smallint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "on_call_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"timezone" varchar(64) NOT NULL,
	"rotation" varchar(10) NOT NULL,
	"handoff_time" time NOT NULL,
	"anchor_date" date NOT NULL,
	"announced_user_id" uuid,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "on_call_schedules_rotation_check" CHECK ("on_call_schedules"."rotation" IN ('daily', 'weekly'))
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "on_call_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_policies" ADD COLUMN "escalation_policy_id" uuid;--> statement-breakpoint
ALTER TABLE "notification_policies" ADD COLUMN "escalation_policy_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_policies" ADD COLUMN "page_severities" text[] DEFAULT '{sev1,sev2}' NOT NULL;--> statement-breakpoint
ALTER TABLE "sre_services" ADD COLUMN "escalation_policy_id" uuid;--> statement-breakpoint
ALTER TABLE "sre_services" ADD COLUMN "escalation_policy_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "escalation_policies" ADD CONSTRAINT "escalation_policies_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escalation_policies" ADD CONSTRAINT "escalation_policies_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_run_id_on_call_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."on_call_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_schedule_id_on_call_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."on_call_schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD CONSTRAINT "on_call_deliveries_channel_id_notification_providers_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."notification_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_overrides" ADD CONSTRAINT "on_call_overrides_schedule_id_on_call_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."on_call_schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_overrides" ADD CONSTRAINT "on_call_overrides_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_overrides" ADD CONSTRAINT "on_call_overrides_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD CONSTRAINT "on_call_runs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD CONSTRAINT "on_call_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD CONSTRAINT "on_call_runs_incident_id_sre_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."sre_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD CONSTRAINT "on_call_runs_policy_id_escalation_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."escalation_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_runs" ADD CONSTRAINT "on_call_runs_acknowledged_by_user_id_user_id_fk" FOREIGN KEY ("acknowledged_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_schedule_members" ADD CONSTRAINT "on_call_schedule_members_schedule_id_on_call_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."on_call_schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_schedule_members" ADD CONSTRAINT "on_call_schedule_members_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_schedules" ADD CONSTRAINT "on_call_schedules_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_schedules" ADD CONSTRAINT "on_call_schedules_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "on_call_schedules" ADD CONSTRAINT "on_call_schedules_announced_user_id_user_id_fk" FOREIGN KEY ("announced_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "escalation_policies_project_name_unique_idx" ON "escalation_policies" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "escalation_policies_organization_id_idx" ON "escalation_policies" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_due_idx" ON "on_call_deliveries" USING btree ("retry_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "on_call_deliveries_run_id_idx" ON "on_call_deliveries" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_project_created_at_idx" ON "on_call_deliveries" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_organization_id_idx" ON "on_call_deliveries" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_schedule_id_idx" ON "on_call_deliveries" USING btree ("schedule_id");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_user_id_idx" ON "on_call_deliveries" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "on_call_deliveries_channel_id_idx" ON "on_call_deliveries" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "on_call_overrides_schedule_ends_at_idx" ON "on_call_overrides" USING btree ("schedule_id","ends_at");--> statement-breakpoint
CREATE INDEX "on_call_overrides_user_id_idx" ON "on_call_overrides" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "on_call_overrides_created_by_user_id_idx" ON "on_call_overrides" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "on_call_runs_incident_opened_at_unique_idx" ON "on_call_runs" USING btree ("incident_id","opened_at");--> statement-breakpoint
CREATE INDEX "on_call_runs_due_idx" ON "on_call_runs" USING btree ("next_step_at") WHERE status = 'paging';--> statement-breakpoint
CREATE INDEX "on_call_runs_project_created_at_idx" ON "on_call_runs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "on_call_runs_organization_id_idx" ON "on_call_runs" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "on_call_runs_policy_id_idx" ON "on_call_runs" USING btree ("policy_id");--> statement-breakpoint
CREATE INDEX "on_call_runs_acknowledged_by_user_id_idx" ON "on_call_runs" USING btree ("acknowledged_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "on_call_schedule_members_schedule_user_unique_idx" ON "on_call_schedule_members" USING btree ("schedule_id","user_id");--> statement-breakpoint
CREATE INDEX "on_call_schedule_members_user_id_idx" ON "on_call_schedule_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "on_call_schedules_project_name_unique_idx" ON "on_call_schedules" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "on_call_schedules_organization_id_idx" ON "on_call_schedules" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "on_call_schedules_announced_user_id_idx" ON "on_call_schedules" USING btree ("announced_user_id");--> statement-breakpoint
CREATE INDEX "on_call_schedules_next_check_at_idx" ON "on_call_schedules" USING btree ("next_check_at");--> statement-breakpoint
ALTER TABLE "notification_policies" ADD CONSTRAINT "notification_policies_escalation_policy_id_escalation_policies_id_fk" FOREIGN KEY ("escalation_policy_id") REFERENCES "public"."escalation_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sre_services" ADD CONSTRAINT "sre_services_escalation_policy_id_escalation_policies_id_fk" FOREIGN KEY ("escalation_policy_id") REFERENCES "public"."escalation_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_policies_escalation_policy_id_idx" ON "notification_policies" USING btree ("escalation_policy_id");--> statement-breakpoint
CREATE INDEX "sre_services_escalation_policy_id_idx" ON "sre_services" USING btree ("escalation_policy_id");--> statement-breakpoint
ALTER TABLE "notification_policies" ADD CONSTRAINT "notification_policies_page_severities_check" CHECK ("notification_policies"."page_severities" <@ '{sev1,sev2,sev3,sev4}'::text[]);