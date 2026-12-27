#!/usr/bin/env node
const catalog = require("../src/lib/billing/plan-catalog.json");
const { getDatabaseSSLConfig } = require("./db-ssl.js");
const { rethrowLockTimeout } = require("./migration-lock.js");

/**
 * Database Seed Script
 *
 * Seeds the database with required initial data:
 * - plan_limits (subscription plans)
 * - overage_pricing (usage-based billing rates)
 *
 * This script is called by db-migrate.js after migrations complete.
 * It's idempotent - safe to run multiple times (uses UPSERT).
 *
 * Usage:
 *   node scripts/db-seed.js
 *   npm run db:seed
 */

// Environment variables with defaults
const DB_HOST = process.env.DB_HOST || "localhost";
const DB_PORT = process.env.DB_PORT || "5432";
const DB_USER = process.env.DB_USER || "postgres";
const DB_PASSWORD = process.env.DB_PASSWORD || "postgres";
const DB_NAME = process.env.DB_NAME || "supercheck";
const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgresql://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}`;

// Logging functions
function log(message) {
  console.log(`[${new Date().toISOString()}] [SEED] ${message}`);
}

function logSuccess(message) {
  console.log(`[${new Date().toISOString()}] [SUCCESS] ${message}`);
}

function logError(message) {
  console.error(`[${new Date().toISOString()}] [ERROR] ${message}`);
}

/**
 * Plan Limits Seed Data
 * Single source of truth for subscription plans
 *
 * Data Retention Model:
 * - dataRetentionDays: Raw monitor check results (Plus: 7d, Pro: 30d, Self-hosted: 7d)
 * - aggregatedDataRetentionDays: Aggregated metrics (Plus: 30d, Pro/Self-hosted: 90d)
 * - jobDataRetentionDays: Job execution logs/results (Plus: 30d, Pro/Self-hosted: 90d)
 *
 * Industry Standards Reference:
 * - GitHub Actions: 90 days default, up to 400 days for private repos
 * - CircleCI: 30 days max for artifacts
 * - GitLab CI: 30-90 days depending on plan
 */
const PLAN_LIMITS_SEED = [
  // Only the plus and pro entries are purchasable plan rows; trial and shared settings are not.
  ...Object.entries(catalog)
    .filter(([plan]) => plan === "free" || plan === "plus" || plan === "pro")
    .map(([plan, details]) => ({ plan, ...details.limits })),
  {
    plan: "unlimited",
    maxMonitors: 999999,
    minCheckIntervalMinutes: 1,
    playwrightMinutesIncluded: 999999,
    k6VuMinutesIncluded: 999999,
    aiCreditsIncluded: 999999,
    sreInvestigationUnitsIncluded: "999999.0000",
    runningCapacity: 999,
    queuedCapacity: 9999,
    maxTeamMembers: 999,
    maxOrganizations: 999,
    maxProjects: 999,
    maxStatusPages: 999,
    maxStatusPageSubscribers: 999999,
    maxOnCallSchedules: null,
    maxEscalationPolicies: null,
    maxOnCallCalls: null,
    customDomains: true,
    dataRetentionDays: 7, // Raw monitor data: 7 days (high frequency, keep lean)
    aggregatedDataRetentionDays: 90, // Aggregated metrics: 3 months max
    jobDataRetentionDays: 90, // Job runs: 3 months max
  },
];

/**
 * Overage Pricing Seed Data
 */
const OVERAGE_PRICING_SEED = [
  {
    plan: "plus",
    playwrightMinutePriceCents: catalog.plus.overageCents.playwrightMinutes,
    k6VuMinutePriceCents: 1, // Legacy fallback for older workers
    k6VuMinutePriceCentsOverride: catalog.plus.overageCents.k6VuMinutes,
    aiCreditPriceCents: 0, // AI credits have no paid overage
    sreInvestigationUnitPriceCents: catalog.plus.overageCents.sreInvestigationUnits,
  },
  {
    plan: "pro",
    playwrightMinutePriceCents: catalog.pro.overageCents.playwrightMinutes,
    k6VuMinutePriceCents: 1, // Legacy fallback for older workers
    k6VuMinutePriceCentsOverride: catalog.pro.overageCents.k6VuMinutes,
    aiCreditPriceCents: 0, // AI credits have no paid overage
    sreInvestigationUnitPriceCents: catalog.pro.overageCents.sreInvestigationUnits,
  },
];

/**
 * Seed plan_limits table
 */
async function seedPlanLimits(client, { preserveExisting = true } = {}) {
  log("Seeding plan_limits table...");

  // Check if table exists
  const tableExists = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.tables 
      WHERE table_schema = 'public' 
      AND table_name = 'plan_limits'
    );
  `.then((result) => result[0]?.exists);

  if (!tableExists) {
    logError("plan_limits table does not exist. Run migrations first.");
    return false;
  }

  // Ensure unique constraint exists for UPSERT
  try {
    await client`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'plan_limits_plan_unique'
          AND conrelid = 'plan_limits'::regclass
        ) THEN
          ALTER TABLE plan_limits ADD CONSTRAINT plan_limits_plan_unique UNIQUE (plan);
        END IF;
      EXCEPTION WHEN duplicate_object THEN
        NULL;
      END $$;
    `;
  } catch (err) {
    rethrowLockTimeout(err);
    logError(`Failed to ensure plan_limits uniqueness: ${err.message}`);
    return false;
  }

  // Upgrade tests and partially migrated databases may predate migration 0071's default cap.
  const hasDefaultCap = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'plan_limits'
      AND column_name = 'default_spending_limit_cents'
    );
  `.then((result) => result[0]?.exists);

  const hasOnCallLimits = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'plan_limits'
      AND column_name = 'max_on_call_calls'
    );
  `.then((result) => result[0]?.exists);

  // Upsert each plan
  for (const plan of PLAN_LIMITS_SEED) {
    try {
      await client`
        INSERT INTO plan_limits (
          id, plan, max_monitors, min_check_interval_minutes,
          playwright_minutes_included, k6_vu_minutes_included, ai_credits_included, sre_investigation_units_included${hasDefaultCap ? client`, default_spending_limit_cents` : client``},
          running_capacity, queued_capacity, max_team_members,
          max_organizations, max_projects, max_status_pages, max_status_page_subscribers,${hasOnCallLimits ? client` max_on_call_schedules, max_escalation_policies, max_on_call_calls,` : client``}
          custom_domains, data_retention_days, aggregated_data_retention_days, job_data_retention_days,
          created_at, updated_at
        )
        VALUES (
          gen_random_uuid(), ${plan.plan}, ${plan.maxMonitors}, ${plan.minCheckIntervalMinutes},
          ${plan.playwrightMinutesIncluded}, ${plan.k6VuMinutesIncluded}, ${plan.aiCreditsIncluded}, ${plan.sreInvestigationUnitsIncluded}${hasDefaultCap ? client`, ${plan.defaultSpendingLimitCents ?? null}` : client``},
          ${plan.runningCapacity}, ${plan.queuedCapacity}, ${plan.maxTeamMembers},
          ${plan.maxOrganizations}, ${plan.maxProjects}, ${plan.maxStatusPages}, ${plan.maxStatusPageSubscribers},${hasOnCallLimits ? client` ${plan.maxOnCallSchedules}, ${plan.maxEscalationPolicies}, ${plan.maxOnCallCalls},` : client``}
          ${plan.customDomains}, ${plan.dataRetentionDays}, ${plan.aggregatedDataRetentionDays}, ${plan.jobDataRetentionDays},
          NOW(), NOW()
        )
        ON CONFLICT (plan) DO UPDATE SET
          max_monitors = EXCLUDED.max_monitors,
          min_check_interval_minutes = EXCLUDED.min_check_interval_minutes,
          playwright_minutes_included = EXCLUDED.playwright_minutes_included,
          k6_vu_minutes_included = EXCLUDED.k6_vu_minutes_included,
          ai_credits_included = EXCLUDED.ai_credits_included,
          sre_investigation_units_included = EXCLUDED.sre_investigation_units_included,
          ${hasDefaultCap ? client`default_spending_limit_cents = EXCLUDED.default_spending_limit_cents,` : client``}
          running_capacity = EXCLUDED.running_capacity,
          queued_capacity = EXCLUDED.queued_capacity,
          max_team_members = EXCLUDED.max_team_members,
          max_organizations = EXCLUDED.max_organizations,
          max_projects = EXCLUDED.max_projects,
          max_status_pages = EXCLUDED.max_status_pages,
          max_status_page_subscribers = EXCLUDED.max_status_page_subscribers,
          ${hasOnCallLimits ? client`max_on_call_schedules = EXCLUDED.max_on_call_schedules, max_escalation_policies = EXCLUDED.max_escalation_policies, max_on_call_calls = EXCLUDED.max_on_call_calls,` : client``}
          custom_domains = EXCLUDED.custom_domains,
          data_retention_days = EXCLUDED.data_retention_days,
          aggregated_data_retention_days = EXCLUDED.aggregated_data_retention_days,
          job_data_retention_days = EXCLUDED.job_data_retention_days,
          updated_at = NOW()
        WHERE ${!preserveExisting}
      `;
      log(`Upserted plan: ${plan.plan}`);
    } catch (err) {
      rethrowLockTimeout(err);
      logError(`Failed to upsert plan ${plan.plan}: ${err.message}`);
      return false;
    }
  }

  logSuccess(`Seeded ${PLAN_LIMITS_SEED.length} plans`);
  return true;
}

/**
 * Seed overage_pricing table
 */
async function seedOveragePricing(client, { preserveExisting = true } = {}) {
  log("Seeding overage_pricing table...");

  // Check if table exists
  const tableExists = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.tables 
      WHERE table_schema = 'public' 
      AND table_name = 'overage_pricing'
    );
  `.then((result) => result[0]?.exists);

  if (!tableExists) {
    logError("overage_pricing table does not exist. Run migrations first.");
    return false;
  }

  const overrideExists = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'overage_pricing'
      AND column_name = 'k6_vu_minute_price_cents_override'
    );
  `.then((result) => result[0]?.exists);
  if (!overrideExists) {
    logError("Migration 0025 is required for pricing seeds. Run npm run db:migrate before npm run db:seed.");
    return false;
  }

  const fractionalPlaywright = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'overage_pricing'
      AND column_name = 'playwright_minute_price_cents' AND data_type = 'numeric'
    );
  `.then((result) => result[0]?.exists);
  if (!fractionalPlaywright) {
    logError("Migration 0026 is required for fractional Playwright pricing. Run npm run db:migrate before npm run db:seed.");
    return false;
  }

  // Ensure unique constraint exists for UPSERT
  try {
    await client`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'overage_pricing_plan_unique'
          AND conrelid = 'overage_pricing'::regclass
        ) THEN
          ALTER TABLE overage_pricing ADD CONSTRAINT overage_pricing_plan_unique UNIQUE (plan);
        END IF;
      EXCEPTION WHEN duplicate_object THEN
        NULL;
      END $$;
    `;
  } catch (err) {
    rethrowLockTimeout(err);
    logError(`Failed to ensure overage_pricing uniqueness: ${err.message}`);
    return false;
  }

  // Upsert each pricing
  for (const pricing of OVERAGE_PRICING_SEED) {
    try {
      await client`
        INSERT INTO overage_pricing (
          id, plan, playwright_minute_price_cents, k6_vu_minute_price_cents, k6_vu_minute_price_cents_override, ai_credit_price_cents, sre_investigation_unit_price_cents,
          created_at, updated_at
        )
        VALUES (
          gen_random_uuid(), ${pricing.plan}, ${pricing.playwrightMinutePriceCents}, 
          ${pricing.k6VuMinutePriceCents}, ${pricing.k6VuMinutePriceCentsOverride}, ${pricing.aiCreditPriceCents}, ${pricing.sreInvestigationUnitPriceCents},
          NOW(), NOW()
        )
        ON CONFLICT (plan) DO UPDATE SET
          playwright_minute_price_cents = EXCLUDED.playwright_minute_price_cents,
          k6_vu_minute_price_cents = EXCLUDED.k6_vu_minute_price_cents,
          k6_vu_minute_price_cents_override = EXCLUDED.k6_vu_minute_price_cents_override,
          ai_credit_price_cents = EXCLUDED.ai_credit_price_cents,
          sre_investigation_unit_price_cents = EXCLUDED.sre_investigation_unit_price_cents,
          updated_at = NOW()
        WHERE ${!preserveExisting}
      `;
      log(`Upserted overage pricing: ${pricing.plan}`);
    } catch (err) {
      rethrowLockTimeout(err);
      logError(
        `Failed to upsert overage pricing ${pricing.plan}: ${err.message}`
      );
      return false;
    }
  }

  logSuccess(`Seeded ${OVERAGE_PRICING_SEED.length} overage pricing entries`);
  return true;
}

/**
 * Verify seeding was successful
 */
async function verifySeeding(client) {
  log("Verifying seed data...");

  // Check plan_limits
  const plans =
    await client`SELECT plan, data_retention_days, aggregated_data_retention_days, job_data_retention_days FROM plan_limits ORDER BY plan`;

  if (plans.length !== 4) {
    logError(`Expected 4 plans, found ${plans.length}`);
    return false;
  }

  for (const plan of plans) {
    log(
      `  ${plan.plan}: monitors ${plan.data_retention_days}d raw / ${plan.aggregated_data_retention_days}d metrics, jobs ${plan.job_data_retention_days}d`
    );
  }

  // Check overage_pricing
  const pricing = await client`SELECT plan FROM overage_pricing ORDER BY plan`;

  if (pricing.length !== 2) {
    logError(`Expected 2 overage pricing entries, found ${pricing.length}`);
    return false;
  }

  logSuccess("Seed verification passed");
  return true;
}

/**
 * Main function
 */
async function main() {
  // Imported seed helpers use the caller's client and need no app dependencies.
  const postgres = require("postgres");
  log("Starting database seeding...");
  log(`Database: ${DATABASE_URL.replace(/:[^:@]*@/, ":***@")}`);

  const client = postgres(DATABASE_URL, { ssl: getDatabaseSSLConfig() });

  try {
    // Replacing configured commercial terms requires an explicit operator flag.
    const options = { preserveExisting: !process.argv.includes("--reset-plan-defaults") };

    // Seed plan_limits
    if (!(await seedPlanLimits(client, options))) {
      await client.end();
      process.exit(1);
    }

    // Seed overage_pricing
    if (!(await seedOveragePricing(client, options))) {
      await client.end();
      process.exit(1);
    }

    // Verify seeding
    if (!(await verifySeeding(client))) {
      await client.end();
      process.exit(1);
    }

    await client.end();
    logSuccess("Database seeding completed successfully");
    process.exit(0);
  } catch (err) {
    logError(`Seeding error: ${err.message}`);
    await client.end();
    process.exit(1);
  }
}

// Export for use by db-migrate.js
module.exports = {
  main,
  seedPlanLimits,
  seedOveragePricing,
  verifySeeding,
  PLAN_LIMITS_SEED,
  OVERAGE_PRICING_SEED,
};

// Run if called directly
if (require.main === module) {
  main();
}
