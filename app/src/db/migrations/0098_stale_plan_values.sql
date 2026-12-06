-- Align historical Plus/Pro rows with the plan catalog. No code reads these values today; a future reader must not
-- pick up stale ones. Each user owns one organization, and AI credits have no overage. Idempotent, data only.
-- Only verified stock contracts change (as in 0027/0028/0071): every other plan_limits field and the three rates must
-- still match the catalog (organizations at 1 or the legacy 2/10), so a custom contract that happens to share one old value keeps all of its own values.
WITH stock AS MATERIALIZED (
  SELECT p.id AS plan_id, o.id AS price_id, p.plan
  FROM plan_limits p JOIN overage_pricing o ON o.plan = p.plan
  WHERE (to_jsonb(p) @> '{
    "plan": "plus", "max_monitors": 50, "min_check_interval_minutes": 1,
    "playwright_minutes_included": 3000, "k6_vu_minutes_included": 30000, "ai_credits_included": 500,
    "sre_investigation_units_included": 100, "default_spending_limit_cents": 7000,
    "running_capacity": 5, "queued_capacity": 50, "max_team_members": 5,
    "max_projects": 10, "max_status_pages": 5, "max_status_page_subscribers": 1000, "custom_domains": true,
    "data_retention_days": 7, "aggregated_data_retention_days": 30, "job_data_retention_days": 30
  }'::jsonb AND p.max_organizations IN (1, 2)
      AND o.playwright_minute_price_cents = 1 AND o.k6_vu_minute_price_cents_override = 0.2
      AND o.sre_investigation_unit_price_cents = 25)
    OR (to_jsonb(p) @> '{
    "plan": "pro", "max_monitors": 200, "min_check_interval_minutes": 1,
    "playwright_minutes_included": 10000, "k6_vu_minutes_included": 100000, "ai_credits_included": 3000,
    "sre_investigation_units_included": 500, "default_spending_limit_cents": 30000,
    "running_capacity": 10, "queued_capacity": 100, "max_team_members": 25,
    "max_projects": 50, "max_status_pages": 20, "max_status_page_subscribers": 10000, "custom_domains": true,
    "data_retention_days": 30, "aggregated_data_retention_days": 90, "job_data_retention_days": 90
  }'::jsonb AND p.max_organizations IN (1, 10)
      AND o.playwright_minute_price_cents = 0.5 AND o.k6_vu_minute_price_cents_override = 0.1
      AND o.sre_investigation_unit_price_cents = 25)
  FOR UPDATE OF p, o
), prices AS (
  UPDATE overage_pricing o SET ai_credit_price_cents = 0, updated_at = now()
  FROM stock WHERE o.id = stock.price_id
    AND ((stock.plan = 'plus' AND o.ai_credit_price_cents = 5) OR (stock.plan = 'pro' AND o.ai_credit_price_cents = 3))
  RETURNING o.id
)
UPDATE plan_limits p SET max_organizations = 1, updated_at = now()
FROM stock WHERE p.id = stock.plan_id
  AND ((stock.plan = 'plus' AND p.max_organizations = 2) OR (stock.plan = 'pro' AND p.max_organizations = 10));
--> statement-breakpoint
ALTER TABLE "overage_pricing" ALTER COLUMN "ai_credit_price_cents" SET DEFAULT 0;
