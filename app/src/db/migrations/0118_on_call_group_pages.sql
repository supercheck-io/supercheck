ALTER TABLE "on_call_deliveries" ADD COLUMN "joined_id" uuid;--> statement-breakpoint
ALTER TABLE "on_call_deliveries" ADD COLUMN "severity" varchar(10);