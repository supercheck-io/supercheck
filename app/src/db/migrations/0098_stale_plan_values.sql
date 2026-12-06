-- Align historical Plus/Pro rows with the plan catalog. No code reads these values today; a future reader must not
-- pick up stale ones. Each user owns one organization, and AI credits have no overage. Idempotent, data only.
-- Only the stale stock values change (as in 0027/0028); a custom contract keeps its own values.
UPDATE plan_limits SET max_organizations = 1
  WHERE (plan = 'plus' AND max_organizations = 2) OR (plan = 'pro' AND max_organizations = 10);
--> statement-breakpoint
UPDATE overage_pricing SET ai_credit_price_cents = 0
  WHERE (plan = 'plus' AND ai_credit_price_cents = 5) OR (plan = 'pro' AND ai_credit_price_cents = 3);
