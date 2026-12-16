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
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { organization, projects } from './organization';
import { user } from './auth';
import { monitors } from './monitor';
import { jobs } from './job';
import type {
  NotificationProviderType,
  NotificationProviderConfig,
  AlertDeliveryMetadata,
  AlertType,
  AlertStatus,
  NotificationType,
  NotificationStatus,
  NotificationContent,
} from './types';

/**
 * Configures different channels for sending alerts (e.g., email, Slack).
 */
export const notificationProviders = pgTable('notification_providers', {
  id: uuid('id')
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  organizationId: uuid('organization_id').references(() => organization.id, {
    onDelete: 'cascade',
  }),
  projectId: uuid('project_id').references(() => projects.id, {
    onDelete: 'cascade',
  }),
  createdByUserId: uuid('created_by_user_id').references(() => user.id, {
    onDelete: 'set null',
  }),
  name: varchar('name', { length: 255 }).notNull(),
  type: varchar('type', { length: 50 })
    .$type<NotificationProviderType>()
    .notNull(),
  config: jsonb('config').$type<NotificationProviderConfig>().notNull(),
  isEnabled: boolean('is_enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

/**
 * Logs the history of alerts that have been sent.
 */
export const alertHistory = pgTable(
  'alert_history',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    message: text('message').notNull(),
    type: varchar('type', { length: 50 }).$type<AlertType>().notNull(),
    target: varchar('target', { length: 255 }).notNull(),
    targetType: varchar('target_type', { length: 50 }).notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    monitorId: uuid('monitor_id').references(() => monitors.id, {
      onDelete: 'set null',
    }),
    jobId: uuid('job_id').references(() => jobs.id, { onDelete: 'set null' }),
    runId: uuid('run_id'),
    outageKey: uuid('outage_key'),
    alertOrdinal: smallint('alert_ordinal'),
    claimAttempts: smallint('claim_attempts'),
    provider: varchar('provider', { length: 100 }).notNull(),
    status: varchar('status', { length: 50 })
      .$type<AlertStatus>()
      .notNull()
      .default('pending'),
    sentAt: timestamp('sent_at', { withTimezone: true }).defaultNow(),
    observedAt: timestamp('observed_at', { withTimezone: true }),
    errorMessage: text('error_message'),
    deliveryMetadata: jsonb('delivery_metadata').$type<AlertDeliveryMetadata>(),
  },
  (table) => ({
    // PERFORMANCE: Indexes for alert history queries
    sentAtIdx: index('alert_history_sent_at_idx').on(table.sentAt),
    jobIdIdx: index('alert_history_job_id_idx').on(table.jobId),
    alertHistoryJobRunProviderUidx: uniqueIndex(
      'alert_history_job_run_provider_uidx',
    )
      .on(table.jobId, table.runId, table.provider)
      .where(
        sql`${table.type} IN ('job_failed', 'job_timeout') AND ${table.runId} IS NOT NULL`,
      ),
    alertHistoryMonitorClaimUidx: uniqueIndex(
      'alert_history_monitor_claim_uidx',
    )
      .on(
        table.monitorId,
        table.outageKey,
        table.type,
        table.alertOrdinal,
        table.provider,
      )
      .where(
        sql`${table.outageKey} IS NOT NULL AND ${table.alertOrdinal} IS NOT NULL`,
      ),
    alertHistoryMonitorSentIdx: index('alert_history_monitor_sent_idx').on(
      table.monitorId,
      table.sentAt.desc().nullsFirst(),
    ),
    alertHistoryProjectSentIdx: index('alert_history_project_sent_idx').on(
      table.projectId,
      table.sentAt.desc().nullsFirst(),
    ),
  }),
);

/**
 * Join table to link monitors with specific notification providers.
 */
export const monitorNotificationSettings = pgTable(
  'monitor_notification_settings',
  {
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    notificationProviderId: uuid('notification_provider_id')
      .notNull()
      .references(() => notificationProviders.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: 'monitor_notification_settings_pk',
      columns: [table.monitorId, table.notificationProviderId],
    }),
    monitorNotificationSettingsNotificationProviderIdIdx: index(
      'monitor_notification_settings_notification_provider_id_idx',
    ).on(table.notificationProviderId),
  }),
);

/**
 * Join table to link jobs with specific notification providers.
 */
export const jobNotificationSettings = pgTable(
  'job_notification_settings',
  {
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    notificationProviderId: uuid('notification_provider_id')
      .notNull()
      .references(() => notificationProviders.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.jobId, table.notificationProviderId] }),
    jobNotificationSettingsNotificationProviderIdIdx: index(
      'job_notification_settings_notification_provider_id_idx',
    ).on(table.notificationProviderId),
  }),
);

/**
 * A generic table for storing user-facing notifications.
 */
export const notifications = pgTable('notifications', {
  id: uuid('id')
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  userId: uuid('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  type: varchar('type', { length: 50 })
    .$type<NotificationType>()
    .notNull()
    .default('email'),
  content: jsonb('content').$type<NotificationContent>().notNull(),
  status: varchar('status', { length: 50 })
    .$type<NotificationStatus>()
    .notNull()
    .default('pending'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
});

/**
 * Configures alert settings for monitors.
 */
export const alerts = pgTable('alerts', {
  id: uuid('id')
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  organizationId: uuid('organization_id').references(() => organization.id, {
    onDelete: 'cascade',
  }),
  monitorId: uuid('monitor_id').references(() => monitors.id, {
    onDelete: 'cascade',
  }),
  enabled: boolean('enabled').default(true).notNull(),
  notificationProviders: jsonb('notification_providers').$type<string[]>(),
  alertOnFailure: boolean('alert_on_failure').default(true).notNull(),
  alertOnRecovery: boolean('alert_on_recovery').default(true),
  alertOnSslExpiration: boolean('alert_on_ssl_expiration').default(false),
  alertOnSuccess: boolean('alert_on_success').default(false),
  alertOnTimeout: boolean('alert_on_timeout').default(false),
  failureThreshold: integer('failure_threshold').default(1).notNull(),
  recoveryThreshold: integer('recovery_threshold').default(1).notNull(),
  customMessage: text('custom_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

// Zod schemas for notification providers
export const notificationProvidersInsertSchema = createInsertSchema(
  notificationProviders,
);
export const notificationProvidersSelectSchema = createSelectSchema(
  notificationProviders,
);

// Zod schemas for alerts
export const alertSchema = createSelectSchema(alerts);
export type Alert = z.infer<typeof alertSchema>;
export const insertAlertSchema = createInsertSchema(alerts);

// Zod schemas for notifications
export const notificationsInsertSchema = createInsertSchema(notifications);
export const notificationsSelectSchema = createSelectSchema(notifications);
