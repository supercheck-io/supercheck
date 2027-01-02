-- Pro includes 10 members (was 25). Idempotent, data only. As in 0098, only a verified stock contract changes: every
-- other plan_limits field and the three rates must still match the catalog, so a custom contract keeps its own value.
UPDATE plan_limits p SET max_team_members = 10, updated_at = now()
FROM overage_pricing o
WHERE o.plan = p.plan
  AND to_jsonb(p) @> '{
    "plan": "pro", "max_monitors": 200, "min_check_interval_minutes": 1,
    "playwright_minutes_included": 10000, "k6_vu_minutes_included": 100000, "ai_credits_included": 3000,
    "sre_investigation_units_included": 500, "default_spending_limit_cents": 30000,
    "running_capacity": 10, "queued_capacity": 100, "max_team_members": 25, "max_organizations": 1,
    "max_projects": 50, "max_status_pages": 20, "max_status_page_subscribers": 10000, "custom_domains": true,
    "data_retention_days": 30, "aggregated_data_retention_days": 90, "job_data_retention_days": 90,
    "max_on_call_schedules": null, "max_escalation_policies": null, "max_on_call_calls": 100
  }'::jsonb
  AND o.playwright_minute_price_cents = 0.5 AND o.k6_vu_minute_price_cents_override = 0.1
  AND o.sre_investigation_unit_price_cents = 25;
