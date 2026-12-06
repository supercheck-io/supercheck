-- Align historical Plus/Pro rows with the plan catalog. No code reads these values today; a future reader must not
-- pick up stale ones. Each user owns one organization, and AI credits have no overage. Idempotent, data only.
-- Only verified stock contracts change (as in 0027/0028/0071): every other stock limit and rate must still match
-- the catalog, so a custom contract that happens to share one old value keeps all of its own values.
WITH stock AS MATERIALIZED (
  SELECT p.id AS plan_id, o.id AS price_id, p.plan
  FROM plan_limits p JOIN overage_pricing o ON o.plan = p.plan
  WHERE (p.plan = 'plus' AND p.max_monitors = 50 AND p.playwright_minutes_included = 3000
      AND p.k6_vu_minutes_included = 30000 AND p.ai_credits_included = 500 AND p.sre_investigation_units_included = 100
      AND p.max_team_members = 5 AND p.max_projects = 10
      AND o.playwright_minute_price_cents = 1 AND o.k6_vu_minute_price_cents_override = 0.2
      AND o.sre_investigation_unit_price_cents = 25)
    OR (p.plan = 'pro' AND p.max_monitors = 200 AND p.playwright_minutes_included = 10000
      AND p.k6_vu_minutes_included = 100000 AND p.ai_credits_included = 3000 AND p.sre_investigation_units_included = 500
      AND p.max_team_members = 25 AND p.max_projects = 50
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
