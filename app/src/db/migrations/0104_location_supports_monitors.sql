-- Per-location uptime-monitor switch. Defaults keep every existing location eligible.
ALTER TABLE "locations" ADD COLUMN IF NOT EXISTS "supports_monitors" boolean DEFAULT true NOT NULL;
