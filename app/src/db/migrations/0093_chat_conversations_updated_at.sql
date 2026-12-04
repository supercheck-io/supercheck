-- Serve the age-based Copilot chat purge: it filters by updated_at alone, which the (user_id, updated_at)
-- index cannot do. A small table, so a plain index build. Forward-only.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '10min';
--> statement-breakpoint
CREATE INDEX "sre_chat_conversations_updated_at_idx" ON "sre_chat_conversations" USING btree ("updated_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
