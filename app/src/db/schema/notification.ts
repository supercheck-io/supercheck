/* ================================
   NOTIFICATION SCHEMA
   -------------------------------
   Tables for notification providers, alerts, and notification history
=================================== */

import {
  integer,
  smallint,
  pgTable,
  text,
  varchar,
  primaryKey,
  timestamp,
  jsonb,
  uuid,
  boolean,
  index,
  check,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { organization, projects } from "./organization";
import { user } from "./auth";
import { monitors } from "./monitor";
import { jobs } from "./job";
import type {
  NotificationProviderType,
  NotificationProviderConfig,
  AlertDeliveryMetadata,
  AlertType,
  AlertStatus,
  NotificationType,
  NotificationStatus,
  NotificationContent,
} from "./types";
import { inValues, NOTIFICATION_PROVIDER_TYPE_VALUES } from "./types";

/**
 * Configures different channels for sending alerts (e.g., email, Slack).
 */
export const notificationProviders = pgTable("notification_providers", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  organizationId: uuid("organization_id").references(() => organization.id, {
    onDelete: "cascade",
  }),
  projectId: uuid("project_id").references(() => projects.id, {
    onDelete: "cascade",
  }),
  createdByUserId: uuid("created_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  name: varchar("name", { length: 255 }).notNull(),
  type: varchar("type", { length: 50 })
    .$type<NotificationProviderType>()
    .notNull(),
  config: jsonb("config").$type<NotificationProviderConfig>().notNull(),
  isEnabled: boolean("is_enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
  (table) => [
    index("notification_providers_created_by_user_id_idx").on(table.createdByUserId),
    index("notification_providers_organization_id_idx").on(table.organizationId),
    index("notification_providers_project_id_idx").on(table.projectId),
    check("notification_providers_organization_id_required_check", sql`organization_id IS NOT NULL`),
    check("notification_providers_project_id_required_check", sql`project_id IS NOT NULL`),
    check("notification_providers_type_check", inValues(table.type, NOTIFICATION_PROVIDER_TYPE_VALUES)),
  ]);

/**
 * Logs the history of alerts that have been sent.
 */
export const alertHistory = pgTable(
  "alert_history",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    message: text("message").notNull(),
    type: varchar("type", { length: 50 }).$type<AlertType>().notNull(),
    target: varchar("target", { length: 255 }).notNull(),
    targetType: varchar("target_type", { length: 50 }).notNull(),
    // Owner of the row: scopes every read, and deleting the project (or its organization) still removes the history.
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // SET NULL, not cascade: alerts outlive a deleted monitor or job and read as "deleted" (both ids NULL).
    // NULLs never collide in the two partial unique indexes below, and a deleted id is never reused.
    monitorId: uuid("monitor_id").references(() => monitors.id, {
      onDelete: "set null",
    }),
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "set null" }),
    // The run that raised a job alert. Deliberately not a foreign key: deleting a run must not scan this table.
    runId: uuid("run_id"),
    // Monitor alert claims (see alertHistoryMonitorClaimUidx). NULL on job alerts, SSL notices and rows written by older workers.
    outageKey: uuid("outage_key"),
    alertOrdinal: smallint("alert_ordinal"),
    claimAttempts: smallint("claim_attempts"),
    provider: varchar("provider", { length: 100 }).notNull(),
    status: varchar("status", { length: 50 })
      .$type<AlertStatus>()
      .notNull()
      .default("pending"),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow(),
    // When the check or run behind the alert was observed. sent_at is the claim/delivery clock; incident
    // recovery compares coalesce(observed_at, sent_at). NULL on rows written by older workers.
    observedAt: timestamp("observed_at", { withTimezone: true }),
    errorMessage: text("error_message"),
    deliveryMetadata: jsonb("delivery_metadata").$type<AlertDeliveryMetadata>(),
  },
  (table) => ({
    // PERFORMANCE: Indexes for alert history queries
    sentAtIdx: index("alert_history_sent_at_idx").on(table.sentAt),
    jobIdIdx: index("alert_history_job_id_idx").on(table.jobId),
    providerSentAtIdx: index("alert_history_provider_sent_at_idx").on(table.provider, table.sentAt.desc().nullsLast()),
    // One failure alert per run and provider: the claim that keeps concurrent or retried runs from re-sending.
    alertHistoryJobRunProviderUidx: uniqueIndex("alert_history_job_run_provider_uidx")
      .on(table.jobId, table.runId, table.provider)
      .where(sql`${table.type} IN ('job_failed', 'job_timeout') AND ${table.runId} IS NOT NULL`),
    // One claim per monitor, outage, alert type, alert number and provider: concurrent evaluators and retries cannot send the same alert twice.
    alertHistoryMonitorClaimUidx: uniqueIndex("alert_history_monitor_claim_uidx")
      .on(table.monitorId, table.outageKey, table.type, table.alertOrdinal, table.provider)
      .where(sql`${table.outageKey} IS NOT NULL AND ${table.alertOrdinal} IS NOT NULL`),
    alertHistoryMonitorSentIdx: index("alert_history_monitor_sent_idx").on(table.monitorId, table.sentAt.desc().nullsFirst()),
    alertHistoryProjectSentIdx: index("alert_history_project_sent_idx").on(table.projectId, table.sentAt.desc().nullsFirst()),
    alertHistoryTypeCheck: check("alert_history_type_check", sql`${table.type} IN ('monitor_failure', 'monitor_recovery', 'job_failed', 'job_success', 'job_timeout', 'ssl_expiring', 'ssl_renewed', 'monitor_warning')`),
    alertHistoryStatusCheck: check("alert_history_status_check", sql`${table.status} IN ('sent', 'failed', 'pending')`),
  })
);

/**
 * Join table to link monitors with specific notification providers.
 */
export const monitorNotificationSettings = pgTable(
  "monitor_notification_settings",
  {
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    notificationProviderId: uuid("notification_provider_id")
      .notNull()
      .references(() => notificationProviders.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "monitor_notification_settings_pk",
      columns: [table.monitorId, table.notificationProviderId],
    }),
    monitorNotificationSettingsNotificationProviderIdIdx: index("monitor_notification_settings_notification_provider_id_idx").on(table.notificationProviderId),
  })
);

/**
 * Join table to link jobs with specific notification providers.
 */
export const jobNotificationSettings = pgTable(
  "job_notification_settings",
  {
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    notificationProviderId: uuid("notification_provider_id")
      .notNull()
      .references(() => notificationProviders.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.jobId, table.notificationProviderId] }),
    jobNotificationSettingsNotificationProviderIdIdx: index("job_notification_settings_notification_provider_id_idx").on(table.notificationProviderId),
  })
);

/**
 * A generic table for storing user-facing notifications.
 */
export const notifications = pgTable("notifications", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  userId: uuid("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  type: varchar("type", { length: 50 })
    .$type<NotificationType>()
    .notNull()
    .default("email"),
  content: jsonb("content").$type<NotificationContent>().notNull(),
  status: varchar("status", { length: 50 })
    .$type<NotificationStatus>()
    .notNull()
    .default("pending"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
},
  (table) => [
    index("notifications_user_created_idx").on(table.userId, table.createdAt.desc().nullsFirst()),
  ]);

/**
 * Configures alert settings for monitors.
 */
export const alerts = pgTable("alerts", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  organizationId: uuid("organization_id").references(() => organization.id, {
    onDelete: "cascade",
  }),
  monitorId: uuid("monitor_id").references(() => monitors.id, {
    onDelete: "cascade",
  }),
  enabled: boolean("enabled").default(true).notNull(),
  notificationProviders: jsonb("notification_providers").$type<string[]>(),
  alertOnFailure: boolean("alert_on_failure").default(true).notNull(),
  alertOnRecovery: boolean("alert_on_recovery").default(true),
  alertOnSslExpiration: boolean("alert_on_ssl_expiration").default(false),
  alertOnSuccess: boolean("alert_on_success").default(false),
  alertOnTimeout: boolean("alert_on_timeout").default(false),
  failureThreshold: integer("failure_threshold").default(1).notNull(),
  recoveryThreshold: integer("recovery_threshold").default(1).notNull(),
  customMessage: text("custom_message"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
  (table) => [
    index("alerts_monitor_id_idx").on(table.monitorId),
    index("alerts_organization_id_idx").on(table.organizationId),
    check("alerts_organization_id_required_check", sql`organization_id IS NOT NULL`),
  ]);

// Zod schemas for notification providers
export const notificationProvidersInsertSchema = createInsertSchema(
  notificationProviders,
  { type: z.enum(NOTIFICATION_PROVIDER_TYPE_VALUES) },
);
export const notificationProvidersSelectSchema = createSelectSchema(
  notificationProviders
);

// Zod schemas for alerts
export const alertSchema = createSelectSchema(alerts);
export type Alert = z.infer<typeof alertSchema>;
export const insertAlertSchema = createInsertSchema(alerts);

// Zod schemas for notifications
export const notificationsInsertSchema = createInsertSchema(notifications);
export const notificationsSelectSchema = createSelectSchema(notifications);
