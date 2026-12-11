CREATE TABLE "user_attribution" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"source" text,
	"medium" text,
	"campaign" text,
	"content" text,
	"term" text,
	"referrer_host" text,
	"heard_about" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "execution_entitlements" ADD COLUMN "welcome_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "execution_entitlements" ADD COLUMN "day3_tip_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_attribution" ADD CONSTRAINT "user_attribution_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Trials that exist at deploy never get the welcome email.
UPDATE "execution_entitlements" SET "welcome_notified_at" = now() WHERE "welcome_notified_at" IS NULL;
