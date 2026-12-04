CREATE TABLE "maintenance_reminders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"incident_id" uuid NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"lead_minutes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "maintenance_window_status_pages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"window_id" uuid NOT NULL,
	"status_page_id" uuid NOT NULL,
	"component_ids" uuid[] NOT NULL,
	"notify_subscribers" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "maintenance_reminders" ADD CONSTRAINT "maintenance_reminders_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_window_status_pages" ADD CONSTRAINT "maintenance_window_status_pages_window_id_maintenance_windows_id_fk" FOREIGN KEY ("window_id") REFERENCES "public"."maintenance_windows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_window_status_pages" ADD CONSTRAINT "maintenance_window_status_pages_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_reminders_incident_start_lead_idx" ON "maintenance_reminders" USING btree ("incident_id","scheduled_for","lead_minutes");--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_window_status_pages_window_page_idx" ON "maintenance_window_status_pages" USING btree ("window_id","status_page_id");--> statement-breakpoint
CREATE INDEX "maintenance_window_status_pages_status_page_id_idx" ON "maintenance_window_status_pages" USING btree ("status_page_id");