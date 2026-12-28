-- Plus includes 10 phone calls a month (was none). Idempotent, data only. As in 0123, only a verified stock contract changes.
UPDATE plan_limits p SET max_on_call_calls = 10, updated_at = now()
FROM overage_pricing o
WHERE o.plan = p.plan
  AND to_jsonb(p) @> '{
    "plan": "plus", "max_monitors": 50, "min_check_interval_minutes": 1,
    "playwright_minutes_included": 3000, "k6_vu_minutes_included": 30000, "ai_credits_included": 500,
    "sre_investigation_units_included": 100, "default_spending_limit_cents": 7000,
    "running_capacity": 5, "queued_capacity": 50, "max_team_members": 5, "max_organizations": 1,
    "max_projects": 10, "max_status_pages": 5, "max_status_page_subscribers": 1000, "custom_domains": true,
    "data_retention_days": 7, "aggregated_data_retention_days": 30, "job_data_retention_days": 30,
    "max_on_call_schedules": 1, "max_escalation_policies": 1, "max_on_call_calls": 0
  }'::jsonb
  AND o.playwright_minute_price_cents = 1 AND o.k6_vu_minute_price_cents_override = 0.2
  AND o.sre_investigation_unit_price_cents = 25;
