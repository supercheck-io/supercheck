/* ================================
   BILLING SCHEMA
   -------------------------------
   Tables for usage-based billing, spending limits, and notifications
=================================== */

import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  uuid,
  numeric,
  index,
  uniqueIndex,
  jsonb,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { organization } from "./organization";
/** Durable completion receipts survive worker loss before usage settlement. */
export const executionUsageReceipts = pgTable(
  "execution_usage_receipts",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    eventType: text("event_type")
      .$type<"playwright_execution" | "k6_execution">()
      .notNull(),
    units: numeric("units", { precision: 10, scale: 4 }).notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    billingPeriodStart: timestamp("billing_period_start", { withTimezone: true }).notNull(),
    billingPeriodEnd: timestamp("billing_period_end", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow(),
    lastError: text("last_error"),
  },
  (table) => ({
    validUsage: check(
      "execution_usage_receipts_valid_usage",
      sql`${table.eventType} IN ('playwright_execution', 'k6_execution') AND ${table.units} >= 0 AND ${table.units} <> 'NaN'::numeric`,
    ),
    runKey: uniqueIndex("execution_usage_receipts_run_key").on(
      table.organizationId,
      table.eventType,
      table.runId,
    ),
    pendingIdx: index("execution_usage_receipts_pending_idx")
      .on(table.nextAttemptAt)
      .where(sql`${table.settledAt} IS NULL`),
  }),
);

/**
 * Webhook idempotency tracking
 * Database-backed storage for multi-instance deployments
 * Prevents duplicate webhook processing across server restarts and instances
 */
export const webhookIdempotency = pgTable(
  "webhook_idempotency",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    webhookId: text("webhook_id").notNull(),
    eventType: text("event_type").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).defaultNow().notNull(),
    // Optional: store result for debugging
    resultStatus: text("result_status").$type<
      "success" | "error" | "skipped"
    >(),
    resultMessage: text("result_message"),
    // TTL for cleanup (24 hours default)
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    // Unique constraint on webhook_id + event_type
    // CRITICAL: Must be uniqueIndex (not index) to prevent race conditions
    // in multi-instance deployments where duplicate webhooks could be processed
    uniqueWebhookEvent: uniqueIndex("webhook_idempotency_unique_idx").on(
      table.webhookId,
      table.eventType
    ),
    // Index for cleanup queries
    expiresAtIdx: index("webhook_idempotency_expires_idx").on(table.expiresAt),
  })
);

/**
 * Organization billing settings
 * Stores spending limits and notification preferences per organization
 */
export const billingSettings = pgTable(
  "billing_settings",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .unique()
      .references(() => organization.id, { onDelete: "cascade" }),

    // Spending limits (in cents to avoid floating point issues)
    monthlySpendingLimitCents: integer("monthly_spending_limit_cents"), // null = no limit
    enableSpendingLimit: boolean("enable_spending_limit")
      .default(false)
      .notNull(),

    // Hard stop when limit reached (vs soft warning)
    hardStopOnLimit: boolean("hard_stop_on_limit").default(false).notNull(),
    // plan_default: the cap follows plan_limits.default_spending_limit_cents with hard stop; custom: the fields above
    spendingLimitSource: text("spending_limit_source")
      .$type<"plan_default" | "custom">()
      .default("plan_default")
      .notNull(),

    // Usage notification thresholds (percentages)
    notifyAt50Percent: boolean("notify_at_50_percent").default(false).notNull(),
    notifyAt80Percent: boolean("notify_at_80_percent").default(true).notNull(),
    notifyAt90Percent: boolean("notify_at_90_percent").default(true).notNull(),
    notifyAt100Percent: boolean("notify_at_100_percent")
      .default(true)
      .notNull(),

    // Notification recipients (JSON array of emails, null = org admins only)
    notificationEmails: jsonb("notification_emails").$type<string[]>(),

    // Track which notifications have been sent this period
    lastNotificationSentAt: timestamp("last_notification_sent_at", { withTimezone: true }),
    notificationsSentThisPeriod: jsonb("notifications_sent_this_period").$type<number[]>(),

    // Metadata
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    spendingLimitSourceCheck: check("billing_settings_spending_limit_source_check", sql`${table.spendingLimitSource} IN ('plan_default', 'custom')`),
  })
);

/**
 * Usage events log
 * Tracks all usage events for audit and billing reconciliation
 */
export const usageEvents = pgTable(
  "usage_events",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),

    // Event details
    eventType: text("event_type")
      .$type<
        | "playwright_execution"
        | "k6_execution"
        | "monitor_execution"
        | "ai_usage"
        | "sre_investigation"
      >()
      .notNull(),
    eventName: text("event_name").notNull(), // e.g., "playwright_minutes", "k6_vu_minutes", "ai_credits"

    // Usage amount
    units: numeric("units", { precision: 10, scale: 4 }).notNull(),
    unitType: text("unit_type").notNull(), // "minutes", "vu_minutes", "credits"

    // Metadata for the event
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),

    // Polar sync status
    syncedToPolar: boolean("synced_to_polar").default(false).notNull(),
    polarEventId: text("polar_event_id"), // ID returned from Polar after sync
    syncError: text("sync_error"),
    syncAttempts: integer("sync_attempts").default(0).notNull(),
    lastSyncAttempt: timestamp("last_sync_attempt", { withTimezone: true }),

    // Billing period this event belongs to
    billingPeriodStart: timestamp("billing_period_start", { withTimezone: true }).notNull(),
    billingPeriodEnd: timestamp("billing_period_end", { withTimezone: true }).notNull(),

    // Timestamps
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    organizationIdIdx: index("usage_events_org_id_idx").on(
      table.organizationId
    ),
    eventTypeIdx: index("usage_events_event_type_idx").on(table.eventType),
    // Durable billing retries look up a run within its organization and meter.
    executionRunIdx: index("usage_events_execution_run_idx")
      .on(table.organizationId, table.eventType, sql`(${table.metadata}->>'runId')`)
      .where(sql`(${table.metadata}->>'runId') IS NOT NULL`),
    investigationRunIdx: index("usage_events_investigation_run_idx")
      .on(table.organizationId, table.eventType, sql`(${table.metadata}->>'investigationRunId')`)
      .where(sql`(${table.metadata}->>'investigationRunId') IS NOT NULL`),
    syncedToPolarIdx: index("usage_events_synced_idx").on(table.syncedToPolar),
    billingPeriodIdx: index("usage_events_billing_period_idx").on(
      table.billingPeriodStart,
      table.billingPeriodEnd
    ),
    createdAtIdx: index("usage_events_created_at_idx").on(table.createdAt),
    usageEventsEventTypeCheck: check("usage_events_event_type_check", sql`${table.eventType} IN ('playwright_execution', 'k6_execution', 'monitor_execution', 'ai_usage', 'sre_investigation')`),
  })
);

/**
 * Usage notifications history
 * Tracks all usage-related notifications sent to organizations
 */
export const usageNotifications = pgTable(
  "usage_notifications",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),

    // Notification type
    notificationType: text("notification_type")
      .$type<
        | "usage_50_percent"
        | "usage_80_percent"
        | "usage_90_percent"
        | "usage_100_percent"
        | "spending_limit_warning"
        | "spending_limit_reached"
        | "billing_period_reset"
      >()
      .notNull(),

    // Resource type (playwright, k6, AI, SRE, combined, or spending)
    resourceType: text("resource_type")
      .$type<"playwright" | "k6" | "ai" | "sre" | "combined" | "spending">()
      .notNull(),

    // Usage details at time of notification
    usageAmount: numeric("usage_amount", { precision: 10, scale: 4 }).notNull(),
    usageLimit: numeric("usage_limit", { precision: 10, scale: 4 }).notNull(),
    usagePercentage: integer("usage_percentage").notNull(),

    // Spending details (for spending limit notifications)
    currentSpendingCents: integer("current_spending_cents"),
    spendingLimitCents: integer("spending_limit_cents"),

    // Recipients
    sentTo: jsonb("sent_to").$type<string[]>().notNull(),

    // Delivery status
    deliveryStatus: text("delivery_status")
      .$type<"pending" | "sent" | "failed">()
      .default("pending")
      .notNull(),
    deliveryError: text("delivery_error"),

    // Billing period
    billingPeriodStart: timestamp("billing_period_start", { withTimezone: true }).notNull(),
    billingPeriodEnd: timestamp("billing_period_end", { withTimezone: true }).notNull(),

    // Timestamps
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (table) => ({
    organizationIdIdx: index("usage_notifications_org_id_idx").on(
      table.organizationId
    ),
    notificationTypeIdx: index("usage_notifications_type_idx").on(
      table.notificationType
    ),
    billingPeriodIdx: index("usage_notifications_billing_period_idx").on(
      table.billingPeriodStart,
      table.billingPeriodEnd
    ),
    usageNotificationsNotificationTypeCheck: check("usage_notifications_notification_type_check", sql`${table.notificationType} IN ('usage_50_percent', 'usage_80_percent', 'usage_90_percent', 'usage_100_percent', 'spending_limit_warning', 'spending_limit_reached', 'billing_period_reset')`),
    usageNotificationsResourceTypeCheck: check("usage_notifications_resource_type_check", sql`${table.resourceType} IN ('playwright', 'k6', 'ai', 'sre', 'combined', 'spending')`),
    usageNotificationsDeliveryStatusCheck: check("usage_notifications_delivery_status_check", sql`${table.deliveryStatus} IN ('pending', 'sent', 'failed')`),
  })
);

/**
 * Overage pricing configuration
 * Stores per-unit overage pricing for each plan
 */
export const overagePricing = pgTable("overage_pricing", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),

  // Plan identifier
  plan: text("plan").$type<"plus" | "pro">().notNull().unique(),

  // Overage pricing (in cents per unit)
  playwrightMinutePriceCents: numeric("playwright_minute_price_cents", { precision: 14, scale: 4, mode: "number" }).notNull(),
  // Fallback only: the integer column cannot hold fractional cents, so the real k6 rate lives in the override below.
  k6VuMinutePriceCents: integer("k6_vu_minute_price_cents").notNull(), // e.g., 1 = $0.01 per VU minute
  // Nullable fractional-cent rate; legacy integer rate remains the fallback.
  k6VuMinutePriceCentsOverride: numeric("k6_vu_minute_price_cents_override", { precision: 14, scale: 4, mode: "number" }),
  aiCreditPriceCents: integer("ai_credit_price_cents").notNull().default(0), // AI credits have no paid overage; legacy column, nothing reads it
  sreInvestigationUnitPriceCents: integer(
    "sre_investigation_unit_price_cents"
  )
    .notNull()
    .default(10), // cents per completed full investigation; plan rows carry the live rate

  // Metadata
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
},
  (table) => ({
    overagePricingPlanCheck: check("overage_pricing_plan_check", sql`${table.plan} IN ('plus', 'pro')`),
  })
);

// Zod schemas for validation
export const executionUsageReceiptsInsertSchema = createInsertSchema(executionUsageReceipts);
export const executionUsageReceiptsSelectSchema = createSelectSchema(executionUsageReceipts);
export const webhookIdempotencyInsertSchema =
  createInsertSchema(webhookIdempotency);
export const webhookIdempotencySelectSchema =
  createSelectSchema(webhookIdempotency);

export const billingSettingsInsertSchema = createInsertSchema(billingSettings);
export const billingSettingsSelectSchema = createSelectSchema(billingSettings);

export const usageEventsInsertSchema = createInsertSchema(usageEvents);
export const usageEventsSelectSchema = createSelectSchema(usageEvents);

export const usageNotificationsInsertSchema =
  createInsertSchema(usageNotifications);
export const usageNotificationsSelectSchema =
  createSelectSchema(usageNotifications);

export const overagePricingInsertSchema = createInsertSchema(overagePricing);
export const overagePricingSelectSchema = createSelectSchema(overagePricing);

// Type exports
export type WebhookIdempotency = typeof webhookIdempotency.$inferSelect;
export type WebhookIdempotencyInsert = typeof webhookIdempotency.$inferInsert;

export type BillingSettings = typeof billingSettings.$inferSelect;
export type BillingSettingsInsert = typeof billingSettings.$inferInsert;

export type UsageEvent = typeof usageEvents.$inferSelect;
export type UsageEventInsert = typeof usageEvents.$inferInsert;

export type UsageNotification = typeof usageNotifications.$inferSelect;
export type UsageNotificationInsert = typeof usageNotifications.$inferInsert;

export type OveragePricing = typeof overagePricing.$inferSelect;
export type OveragePricingInsert = typeof overagePricing.$inferInsert;
