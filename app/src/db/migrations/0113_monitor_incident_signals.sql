CREATE TABLE "monitor_incident_signals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"monitor_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message" text,
	"observed_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_incident_signals_kind_check" CHECK ("monitor_incident_signals"."kind" IN ('failure', 'recovery'))
);
--> statement-breakpoint
ALTER TABLE "monitor_incident_signals" ADD CONSTRAINT "monitor_incident_signals_monitor_id_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "monitor_incident_signals_signal_idx" ON "monitor_incident_signals" USING btree ("monitor_id","kind","observed_at");--> statement-breakpoint
CREATE INDEX "monitor_incident_signals_created_at_idx" ON "monitor_incident_signals" USING btree ("created_at");