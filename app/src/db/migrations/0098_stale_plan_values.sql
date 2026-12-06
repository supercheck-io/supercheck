-- Align historical Plus/Pro rows with the plan catalog. No code reads these values today; a future reader must not
-- pick up stale ones. Each user owns one organization, and AI credits have no overage. Idempotent, data only.
UPDATE plan_limits SET max_organizations = 1 WHERE plan IN ('plus', 'pro') AND max_organizations <> 1;
--> statement-breakpoint
UPDATE overage_pricing SET ai_credit_price_cents = 0 WHERE plan IN ('plus', 'pro') AND ai_credit_price_cents <> 0;
