CREATE TABLE "sre_copilot_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"tool" varchar(64) NOT NULL,
	"args" jsonb NOT NULL,
	"preview" jsonb NOT NULL,
	"status" varchar(15) DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sre_copilot_actions" ADD CONSTRAINT "sre_copilot_actions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sre_copilot_actions" ADD CONSTRAINT "sre_copilot_actions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sre_copilot_actions" ADD CONSTRAINT "sre_copilot_actions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sre_copilot_actions" ADD CONSTRAINT "sre_copilot_actions_conversation_id_sre_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."sre_chat_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sre_copilot_actions_conversation_created_idx" ON "sre_copilot_actions" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "sre_copilot_actions_user_status_idx" ON "sre_copilot_actions" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "sre_copilot_actions_organization_id_idx" ON "sre_copilot_actions" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "sre_copilot_actions_project_id_idx" ON "sre_copilot_actions" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "sre_copilot_actions" ADD CONSTRAINT "sre_copilot_actions_status_check" CHECK ("sre_copilot_actions"."status" IN ('pending', 'executing', 'succeeded', 'failed', 'cancelled', 'expired'));
