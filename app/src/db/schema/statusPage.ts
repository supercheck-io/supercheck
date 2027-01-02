/* ================================
   STATUS PAGE SCHEMA
   -------------------------------
   Tables for status page functionality including pages, components,
   incidents, subscribers, and metrics
=================================== */

import {
  integer,
  pgTable,
  text,
  varchar,
  primaryKey,
  timestamp,
  jsonb,
  uuid,
  boolean,
  uniqueIndex,
  index,
  type AnyPgColumn,
  check,
} from "drizzle-orm/pg-core";
import { sql, relations } from "drizzle-orm";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-zod";
import { organization, projects } from "./organization";
import { user } from "./auth";
import { monitors } from "./monitor";
import { sreIncidents, sreServices } from "./sre";
import { maintenanceWindows } from "./maintenance";
import type {
  StatusPageStatus,
  ComponentStatus,
  IncidentStatus,
  IncidentImpact,
  SubscriberMode,
} from "./types";
import { inValues, COMPONENT_STATUS_VALUES, INCIDENT_STATUS_VALUES, INCIDENT_IMPACT_VALUES } from "./types";

/**
 * Stores status page configurations with UUID-based subdomains and an optional chosen address
 */
export const statusPages = pgTable(
  "status_pages",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    createdByUserId: uuid("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    name: varchar("name", { length: 255 }).notNull(),
    subdomain: varchar("subdomain", { length: 36 }).unique().notNull(),
    // The address people chose; `subdomain` keeps working next to it. Rules: lib/status-pages/address.ts.
    address: varchar("address", { length: 40 }),
    status: varchar("status", { length: 50 })
      .$type<StatusPageStatus>()
      .notNull()
      .default("draft"),
    pageDescription: text("page_description"),
    headline: varchar("headline", { length: 255 }),
    supportUrl: varchar("support_url", { length: 500 }),
    allowPageSubscribers: boolean("allow_page_subscribers").default(true),
    allowIncidentSubscribers: boolean("allow_incident_subscribers").default(
      true
    ),
    allowEmailSubscribers: boolean("allow_email_subscribers").default(true),
    allowWebhookSubscribers: boolean("allow_webhook_subscribers").default(true),
    allowSlackSubscribers: boolean("allow_slack_subscribers").default(true),
    allowRssFeed: boolean("allow_rss_feed").default(true),
    notificationsFromEmail: varchar("notifications_from_email", { length: 255 }),
    notificationsEmailFooter: text("notifications_email_footer"),
    timezone: varchar("timezone", { length: 50 }).default("UTC"),
    // Language for public status page UI strings (ISO 639-1 code)
    language: varchar("language", { length: 10 }).default("en").notNull(),
    // Branding
    cssBodyBackgroundColor: varchar("css_body_background_color", {
      length: 7,
    }).default("#ffffff"),
    cssFontColor: varchar("css_font_color", { length: 7 }).default("#333333"),
    cssLightFontColor: varchar("css_light_font_color", { length: 7 }).default(
      "#666666"
    ),
    cssGreens: varchar("css_greens", { length: 7 }).default("#2ecc71"),
    cssYellows: varchar("css_yellows", { length: 7 }).default("#f1c40f"),
    cssOranges: varchar("css_oranges", { length: 7 }).default("#e67e22"),
    cssBlues: varchar("css_blues", { length: 7 }).default("#3498db"),
    cssReds: varchar("css_reds", { length: 7 }).default("#e74c3c"),
    cssBorderColor: varchar("css_border_color", { length: 7 }).default(
      "#ecf0f1"
    ),
    cssGraphColor: varchar("css_graph_color", { length: 7 }).default("#3498db"),
    cssLinkColor: varchar("css_link_color", { length: 7 }).default("#3498db"),
    cssNoData: varchar("css_no_data", { length: 7 }).default("#bdc3c7"),
    faviconLogo: varchar("favicon_logo", { length: 500 }),
    transactionalLogo: varchar("transactional_logo", { length: 500 }),
    heroCover: varchar("hero_cover", { length: 500 }),
    customDomain: varchar("custom_domain", { length: 255 }),
    customDomainVerified: boolean("custom_domain_verified").default(false),
    customDomainLastCheckedAt: timestamp("custom_domain_last_checked_at", { withTimezone: true }),
    // When this page took the hostname; an unverified claim expires from here, not from later edits.
    customDomainClaimedAt: timestamp("custom_domain_claimed_at", { withTimezone: true }),
    // Consecutive daily checks that found no ownership TXT proof; verification is cleared after several.
    customDomainMissingProofChecks: integer("custom_domain_missing_proof_checks").default(0).notNull(),
    theme: jsonb("theme").$type<Record<string, unknown>>().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    uniqueAddress: uniqueIndex("status_pages_address_idx").on(table.address).where(sql`address IS NOT NULL`),
    statusPagesAddressCheck: check(
      "status_pages_address_check",
      sql`address ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' AND address !~ '^([a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$'`
    ),
    // Prevent duplicate custom domains while allowing NULL values
    uniqueCustomDomain: uniqueIndex("status_pages_custom_domain_idx")
      .on(table.customDomain)
      .where(sql`custom_domain IS NOT NULL`),
    statusPagesOrgProjectIdx: index("status_pages_org_project_idx").on(table.organizationId, table.projectId),
    statusPagesCreatedByUserIdIdx: index("status_pages_created_by_user_id_idx").on(table.createdByUserId),
    statusPagesProjectIdIdx: index("status_pages_project_id_idx").on(table.projectId),
    statusPagesSubdomainLowercase: check("status_pages_subdomain_lowercase_check", sql`subdomain = lower(subdomain)`),
    statusPagesCustomDomainLowercase: check("status_pages_custom_domain_lowercase_check", sql`custom_domain = lower(custom_domain)`),
    statusPagesStatusCheck: check("status_pages_status_check", sql`${table.status} IN ('draft', 'published', 'archived')`),
  })
);

/**
 * Addresses a page gave up by a change or its deletion, written by a trigger. No foreign keys: the row must outlive the
 * page and its organization, so nobody else can take over a name that customers still know.
 */
export const statusPageReleasedAddresses = pgTable("status_page_released_addresses", {
  id: uuid("id").primaryKey().defaultRandom(),
  address: varchar("address", { length: 40 }).notNull().unique(),
  statusPageId: uuid("status_page_id").notNull(),
  organizationId: uuid("organization_id").notNull(),
  releasedAt: timestamp("released_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [index("status_page_released_addresses_released_at_idx").on(table.releasedAt)]);

/**
 * Status page components linked to monitors
 */
export const statusPageComponents = pgTable("status_page_components", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  statusPageId: uuid("status_page_id")
    .notNull()
    .references(() => statusPages.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  status: varchar("status", { length: 50 })
    .$type<ComponentStatus>()
    .notNull()
    .default("operational"),
  showcase: boolean("showcase").default(true),
  onlyShowIfDegraded: boolean("only_show_if_degraded").default(false),
  serviceId: uuid("service_id").references((): AnyPgColumn => sreServices.id, { onDelete: "set null" }),
  automationEmail: varchar("automation_email", { length: 255 }),
  startDate: timestamp("start_date", { withTimezone: true }),
  position: integer("position").default(0),
  // Aggregation settings for multiple monitors
  aggregationMethod: varchar("aggregation_method", { length: 50 })
    .default("worst_case")
    .notNull(),
  failureThreshold: integer("failure_threshold").default(1).notNull(),
  autoCreateIncidents: boolean("auto_create_incidents").default(false).notNull(),
  // What an automatically opened incident declares; the defaults are what it always did.
  autoIncidentImpact: varchar("auto_incident_impact", { length: 20 }).default("major").notNull(),
  autoIncidentNotify: boolean("auto_incident_notify").default(true).notNull(),
  // A manual resolve keeps automatic incidents off until the component recovers.
  autoIncidentSuppressed: boolean("auto_incident_suppressed").default(false).notNull(),
  lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (table) => ({ serviceIdx: index("status_page_components_service_idx").on(table.serviceId), reconciliationIdx: index("status_page_components_reconciliation_idx").on(table.lastReconciledAt, table.id),
    statusPageComponentsStatusPageIdIdx: index("status_page_components_status_page_id_idx").on(table.statusPageId),
    statusPageComponentsStatusCheck: check("status_page_components_status_check", inValues(table.status, COMPONENT_STATUS_VALUES)),
  }));

/**
 * Join table to link status page components with multiple monitors
 */
export const statusPageComponentMonitors = pgTable(
  "status_page_component_monitors",
  {
    componentId: uuid("component_id")
      .notNull()
      .references(() => statusPageComponents.id, { onDelete: "cascade" }),
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    weight: integer("weight").default(1).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.componentId, table.monitorId] }),
    statusPageComponentMonitorsMonitorIdIdx: index("status_page_component_monitors_monitor_id_idx").on(table.monitorId),
  })
);

/**
 * Incidents with workflow support
 */
export const incidents = pgTable("incidents", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  statusPageId: uuid("status_page_id")
    .notNull()
    .references(() => statusPages.id, { onDelete: "cascade" }),
  createdByUserId: uuid("created_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  sourceComponentId: uuid("source_component_id").references(() => statusPageComponents.id, { onDelete: "set null" }),
  name: varchar("name", { length: 255 }).notNull(),
  status: varchar("status", { length: 50 })
    .$type<IncidentStatus>()
    .notNull()
    .default("investigating"),
  impact: varchar("impact", { length: 50 })
    .$type<IncidentImpact>()
    .notNull()
    .default("minor"),
  impactOverride: varchar("impact_override", { length: 50 }),
  body: text("body"),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  scheduledUntil: timestamp("scheduled_until", { withTimezone: true }),
  scheduledRemindPrior: boolean("scheduled_remind_prior").default(true),
  autoTransitionToMaintenanceState: boolean(
    "auto_transition_to_maintenance_state"
  ).default(true),
  autoTransitionToOperationalState: boolean(
    "auto_transition_to_operational_state"
  ).default(true),
  scheduledAutoInProgress: boolean("scheduled_auto_in_progress").default(true),
  scheduledAutoCompleted: boolean("scheduled_auto_completed").default(true),
  autoTransitionDeliverNotificationsAtStart: boolean(
    "auto_transition_deliver_notifications_at_start"
  ).default(true),
  autoTransitionDeliverNotificationsAtEnd: boolean(
    "auto_transition_deliver_notifications_at_end"
  ).default(true),
  // Hours before a scheduled start at which a reminder is sent (JSON array); read for maintenance-window posts only.
  reminderIntervals: varchar("reminder_intervals", { length: 100 }).default(
    "[3,6,12,24]"
  ),
  metadata: jsonb("metadata").default({}),
  deliverNotifications: boolean("deliver_notifications").default(true),
  backfillDate: timestamp("backfill_date", { withTimezone: true }),
  backfilled: boolean("backfilled").default(false),
  monitoringAt: timestamp("monitoring_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  sreIncidentId: uuid("sre_incident_id").references((): AnyPgColumn => sreIncidents.id, { onDelete: "set null" }),
  shortlink: varchar("shortlink", { length: 255 }),
  /** Set when a maintenance window published this scheduled incident; ending or cancelling the window updates it. */
  maintenanceWindowId: uuid("maintenance_window_id").references((): AnyPgColumn => maintenanceWindows.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (table) => ({
  maintenanceWindowIdx: index("incidents_maintenance_window_id_idx").on(table.maintenanceWindowId),
  automaticOpenIdx: uniqueIndex("incidents_open_automatic_component_idx").on(table.sourceComponentId).where(sql`${table.sourceComponentId} is not null and ${table.status} <> 'resolved'`),
  sourceComponentIdx: index("incidents_source_component_idx").on(table.sourceComponentId),
  incidentsSreIncidentIdIdx: index("incidents_sre_incident_id_idx").on(table.sreIncidentId),
  srePageIdx: index("incidents_sre_page_idx").on(table.statusPageId, table.sreIncidentId).where(sql`${table.sreIncidentId} is not null`),
    incidentsStatusPageCreatedIdx: index("incidents_status_page_created_idx").on(table.statusPageId, table.createdAt.desc().nullsFirst()),
    incidentsCreatedByUserIdIdx: index("incidents_created_by_user_id_idx").on(table.createdByUserId),
    incidentsStatusCheck: check("incidents_status_check", inValues(table.status, INCIDENT_STATUS_VALUES)),
    incidentsImpactCheck: check("incidents_impact_check", inValues(table.impact, INCIDENT_IMPACT_VALUES)),
  }));

/**
 * Where a recurring maintenance window posts. The tick publishes one scheduled incident per occurrence to each
 * page listed here; one-off windows post once at creation and need no row.
 */
export const maintenanceWindowStatusPages = pgTable("maintenance_window_status_pages", {
  id: uuid("id").primaryKey().$defaultFn(() => sql`uuidv7()`),
  windowId: uuid("window_id").notNull().references(() => maintenanceWindows.id, { onDelete: "cascade" }),
  statusPageId: uuid("status_page_id").notNull().references(() => statusPages.id, { onDelete: "cascade" }),
  componentIds: uuid("component_ids").array().notNull(),
  notifySubscribers: boolean("notify_subscribers").notNull().default(false),
  /** Start of the occurrence last posted here, so a post that was since deleted or edited is not made again. */
  postedOccurrenceStartsAt: timestamp("posted_occurrence_starts_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  windowPageUniqueIdx: uniqueIndex("maintenance_window_status_pages_window_page_idx").on(table.windowId, table.statusPageId),
  statusPageIdx: index("maintenance_window_status_pages_status_page_id_idx").on(table.statusPageId),
}));

/**
 * One row per reminder sent for a scheduled maintenance: the unique key is what makes a reminder fire once per
 * incident, occurrence start and lead time, across ticks, replicas and restarts. A rescheduled occurrence has a
 * new start, so it earns fresh reminders.
 */
export const maintenanceReminders = pgTable("maintenance_reminders", {
  id: uuid("id").primaryKey().$defaultFn(() => sql`uuidv7()`),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
  leadMinutes: integer("lead_minutes").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  reminderUniqueIdx: uniqueIndex("maintenance_reminders_incident_start_lead_idx").on(table.incidentId, table.scheduledFor, table.leadMinutes),
}));

/**
 * Incident updates with notification controls
 */
export const incidentUpdates = pgTable("incident_updates", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id, { onDelete: "cascade" }),
  createdByUserId: uuid("created_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  body: text("body").notNull(),
  status: varchar("status", { length: 50 })
    .$type<IncidentStatus>()
    .notNull()
    .default("investigating"),
  deliverNotifications: boolean("deliver_notifications").default(true),
  displayAt: timestamp("display_at", { withTimezone: true }).defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
  (table) => [
    index("incident_updates_created_by_user_id_idx").on(table.createdByUserId),
    index("incident_updates_incident_id_idx").on(table.incidentId),
    check("incident_updates_status_check", inValues(table.status, INCIDENT_STATUS_VALUES)),
  ]);

/**
 * Affected components for incidents
 */
export const incidentComponents = pgTable("incident_components", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id, { onDelete: "cascade" }),
  componentId: uuid("component_id")
    .notNull()
    .references(() => statusPageComponents.id, { onDelete: "cascade" }),
  oldStatus: varchar("old_status", { length: 50 }),
  newStatus: varchar("new_status", { length: 50 }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
}, (table) => ({ componentIdx: index("incident_components_component_idx").on(table.componentId),
    incidentComponentsIncidentIdIdx: index("incident_components_incident_id_idx").on(table.incidentId),
  }));

/**
 * Incident templates for common issues
 */
export const incidentTemplates = pgTable("incident_templates", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  statusPageId: uuid("status_page_id")
    .notNull()
    .references(() => statusPages.id, { onDelete: "cascade" }),
  createdByUserId: uuid("created_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  name: varchar("name", { length: 255 }).notNull(),
  title: varchar("title", { length: 255 }).notNull(),
  body: text("body").notNull(),
  updateStatus: varchar("update_status", { length: 50 }).default(
    "investigating"
  ),
  shouldSendNotifications: boolean("should_send_notifications").default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
  (table) => [
    index("incident_templates_created_by_user_id_idx").on(table.createdByUserId),
    index("incident_templates_status_page_id_idx").on(table.statusPageId),
  ]);

/**
 * Template component associations
 */
export const incidentTemplateComponents = pgTable(
  "incident_template_components",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    templateId: uuid("template_id")
      .notNull()
      .references(() => incidentTemplates.id, { onDelete: "cascade" }),
    componentId: uuid("component_id")
      .notNull()
      .references(() => statusPageComponents.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  }
,
  (table) => [
    index("incident_template_components_component_id_idx").on(table.componentId),
    uniqueIndex("incident_template_components_unique_idx").on(table.templateId, table.componentId),
  ]);

/**
 * Subscribers with enhanced preferences
 */
export const statusPageSubscribers = pgTable("status_page_subscribers", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`),
  statusPageId: uuid("status_page_id")
    .notNull()
    .references(() => statusPages.id, { onDelete: "cascade" }),
  email: varchar("email", { length: 255 }),
  endpoint: varchar("endpoint", { length: 500 }),
  mode: varchar("mode", { length: 50 }).$type<SubscriberMode>().notNull(),
  skipConfirmationNotification: boolean(
    "skip_confirmation_notification"
  ).default(false),
  quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
  purgeAt: timestamp("purge_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  // Legacy plaintext; new tokens are stored only as a SHA-256 hash.
  verificationToken: varchar("verification_token", { length: 255 }),
  verificationTokenHash: varchar("verification_token_hash", { length: 64 }),
  // Webhook security and delivery tracking
  // Encrypted (secret-crypto) signing secret; webhook_secret is the legacy plaintext, cleared on first use.
  webhookSecretEncrypted: text("webhook_secret_encrypted"),
  // Ownership challenge for webhook subscribers. The raw token is only sent to
  // the endpoint; the row keeps its SHA-256 hash and expiry.
  webhookVerificationTokenHash: varchar("webhook_verification_token_hash", {
    length: 64,
  }),
  webhookVerificationExpiresAt: timestamp("webhook_verification_expires_at", { withTimezone: true }),
  webhookFailures: integer("webhook_failures").default(0),
  webhookLastAttemptAt: timestamp("webhook_last_attempt_at", { withTimezone: true }),
  webhookLastError: text("webhook_last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
(table) => ({
  // Prevent duplicate email subscribers per status page
  uniqueEmailPerPage: uniqueIndex("status_page_subscribers_email_idx")
    .on(table.statusPageId, table.email)
    .where(sql`email IS NOT NULL`),
  // Prevent duplicate webhook subscribers per status page
  uniqueEndpointPerPage: uniqueIndex("status_page_subscribers_endpoint_idx")
    .on(table.statusPageId, table.endpoint)
    .where(sql`endpoint IS NOT NULL`),
  uniqueVerificationTokenHash: uniqueIndex("status_page_subscribers_verification_token_hash_idx")
    .on(table.verificationTokenHash)
    .where(sql`verification_token_hash IS NOT NULL`),
  legacyVerificationToken: index("status_page_subscribers_verification_token_idx")
    .on(table.verificationToken)
    .where(sql`verification_token IS NOT NULL`),
    statusPageSubscribersActiveIdx: index("status_page_subscribers_active_idx").on(table.statusPageId).where(sql`purge_at IS NULL`),
    statusPageSubscribersPurgeAtIdx: index("status_page_subscribers_purge_at_idx").on(table.purgeAt).where(sql`purge_at IS NOT NULL`),
    statusPageSubscribersStatusPageIdIdx: index("status_page_subscribers_status_page_id_idx").on(table.statusPageId),
    statusPageSubscribersModeCheck: check("status_page_subscribers_mode_check", sql`${table.mode} IN ('email', 'webhook', 'slack')`),
  })
);

/**
 * Component-specific subscriptions
 */
export const statusPageComponentSubscriptions = pgTable(
  "status_page_component_subscriptions",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    subscriberId: uuid("subscriber_id")
      .notNull()
      .references(() => statusPageSubscribers.id, { onDelete: "cascade" }),
    componentId: uuid("component_id")
      .notNull()
      .references(() => statusPageComponents.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    // Prevent duplicate component subscriptions per subscriber
    uniqueSubscriberComponent: uniqueIndex("status_page_component_subs_unique_idx")
      .on(table.subscriberId, table.componentId),
    statusPageComponentSubscriptionsComponentIdIdx: index("status_page_component_subscriptions_component_id_idx").on(table.componentId),
  })
);

/**
 * Incident-specific subscriptions
 */
export const statusPageIncidentSubscriptions = pgTable(
  "status_page_incident_subscriptions",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    incidentId: uuid("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    subscriberId: uuid("subscriber_id")
      .notNull()
      .references(() => statusPageSubscribers.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    // Prevent duplicate incident subscriptions per subscriber
    uniqueSubscriberIncident: uniqueIndex("status_page_incident_subs_unique_idx")
      .on(table.subscriberId, table.incidentId),
    statusPageIncidentSubscriptionsIncidentIdIdx: index("status_page_incident_subscriptions_incident_id_idx").on(table.incidentId),
  })
);

/**
 * Status page metrics with detailed tracking
 */
export const statusPageMetrics = pgTable(
  "status_page_metrics",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    statusPageId: uuid("status_page_id")
      .notNull()
      .references(() => statusPages.id, { onDelete: "cascade" }),
    componentId: uuid("component_id").references(
      () => statusPageComponents.id,
      { onDelete: "cascade" }
    ),
    date: timestamp("date", { withTimezone: true }).notNull(),
    uptimePercentage: varchar("uptime_percentage", { length: 10 }),
    totalChecks: integer("total_checks").default(0),
    successfulChecks: integer("successful_checks").default(0),
    failedChecks: integer("failed_checks").default(0),
    averageResponseTimeMs: integer("average_response_time_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    dateIdx: uniqueIndex("status_page_metrics_date_component_idx").on(
      table.statusPageId,
      table.componentId,
      table.date
    ),
    statusPageMetricsComponentIdIdx: index("status_page_metrics_component_id_idx").on(table.componentId),
  })
);

/**
 * Postmortems for incident analysis
 */
export const postmortems = pgTable(
  "postmortems",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    incidentId: uuid("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    createdByUserId: uuid("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    body: text("body").notNull(),
    bodyLastUpdatedAt: timestamp("body_last_updated_at", { withTimezone: true }).defaultNow(),
    ignored: boolean("ignored").default(false),
    notifiedSubscribers: boolean("notified_subscribers").default(false),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    incidentIdx: uniqueIndex("postmortems_incident_idx").on(table.incidentId),
    postmortemsCreatedByUserIdIdx: index("postmortems_created_by_user_id_idx").on(table.createdByUserId),
  })
);

/* ================================
   STATUS PAGE RELATIONS
   -------------------------------
   Define Drizzle ORM relations for status pages
=================================== */

// Incidents relations
export const incidentsRelations = relations(incidents, ({ one, many }) => ({
  statusPage: one(statusPages, {
    fields: [incidents.statusPageId],
    references: [statusPages.id],
  }),
  updates: many(incidentUpdates),
  affectedComponents: many(incidentComponents),
  postmortem: one(postmortems),
}));

// Incident Updates relations
export const incidentUpdatesRelations = relations(
  incidentUpdates,
  ({ one }) => ({
    incident: one(incidents, {
      fields: [incidentUpdates.incidentId],
      references: [incidents.id],
    }),
  })
);

// Incident Components relations
export const incidentComponentsRelations = relations(
  incidentComponents,
  ({ one }) => ({
    incident: one(incidents, {
      fields: [incidentComponents.incidentId],
      references: [incidents.id],
    }),
    component: one(statusPageComponents, {
      fields: [incidentComponents.componentId],
      references: [statusPageComponents.id],
    }),
  })
);

// Status Page Components relations
export const statusPageComponentsRelations = relations(
  statusPageComponents,
  ({ one, many }) => ({
    statusPage: one(statusPages, {
      fields: [statusPageComponents.statusPageId],
      references: [statusPages.id],
    }),
    monitors: many(statusPageComponentMonitors),
    incidents: many(incidentComponents),
  })
);

// Status Page Component Monitors relations
export const statusPageComponentMonitorsRelations = relations(
  statusPageComponentMonitors,
  ({ one }) => ({
    component: one(statusPageComponents, {
      fields: [statusPageComponentMonitors.componentId],
      references: [statusPageComponents.id],
    }),
    monitor: one(monitors, {
      fields: [statusPageComponentMonitors.monitorId],
      references: [monitors.id],
    }),
  })
);

// Status Page Subscribers relations
export const statusPageSubscribersRelations = relations(
  statusPageSubscribers,
  ({ one }) => ({
    statusPage: one(statusPages, {
      fields: [statusPageSubscribers.statusPageId],
      references: [statusPages.id],
    }),
  })
);

// Zod Schemas for Status Pages
export const statusPagesInsertSchema = createInsertSchema(statusPages);
export const statusPagesSelectSchema = createSelectSchema(statusPages);
export const statusPagesUpdateSchema = createUpdateSchema(statusPages);

export const statusPageComponentsInsertSchema =
  createInsertSchema(statusPageComponents);
export const statusPageComponentsSelectSchema =
  createSelectSchema(statusPageComponents);

export const statusPageComponentMonitorsInsertSchema = createInsertSchema(
  statusPageComponentMonitors
);
export const statusPageComponentMonitorsSelectSchema = createSelectSchema(
  statusPageComponentMonitors
);

export const incidentsInsertSchema = createInsertSchema(incidents);
export const incidentsSelectSchema = createSelectSchema(incidents);
export const incidentsUpdateSchema = createUpdateSchema(incidents);

export const incidentUpdatesInsertSchema = createInsertSchema(incidentUpdates);
export const incidentUpdatesSelectSchema = createSelectSchema(incidentUpdates);

export const incidentTemplatesInsertSchema =
  createInsertSchema(incidentTemplates);
export const incidentTemplatesSelectSchema =
  createSelectSchema(incidentTemplates);

export const statusPageSubscribersInsertSchema = createInsertSchema(
  statusPageSubscribers
);
export const statusPageSubscribersSelectSchema = createSelectSchema(
  statusPageSubscribers
);

export const statusPageMetricsInsertSchema =
  createInsertSchema(statusPageMetrics);
export const statusPageMetricsSelectSchema =
  createSelectSchema(statusPageMetrics);

export const postmortemsInsertSchema = createInsertSchema(postmortems);
export const postmortemsSelectSchema = createSelectSchema(postmortems);

/** Transactional notification outbox and per-recipient delivery history. */
export const statusPageNotificationEvents = pgTable("status_page_notification_events", {
  id: uuid("id").primaryKey().$defaultFn(() => sql`uuidv7()`),
  incidentId: uuid("incident_id").notNull().references(() => incidents.id, { onDelete: "cascade" }),
  updateId: uuid("update_id").notNull().references(() => incidentUpdates.id, { onDelete: "cascade" }),
  isCreation: boolean("is_creation").default(false).notNull(),
  expandedAt: timestamp("expanded_at", { withTimezone: true }),
  // Subscribers get notices in this order. now() is when the transaction began, before it waited for the incident's lock.
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().$defaultFn(() => sql`clock_timestamp()`).notNull(),
}, (table) => ({ updateUnique: uniqueIndex("status_page_notification_event_update_idx").on(table.updateId), incidentIdx: index("status_page_notification_events_incident_idx").on(table.incidentId), pendingIdx: index("status_page_notification_events_pending_idx").on(table.createdAt).where(sql`${table.expandedAt} is null`), expandedCreatedAtIdx: index("status_page_notification_events_expanded_created_at_idx").on(table.createdAt).where(sql`${table.expandedAt} is not null`) }));

export const statusPageNotificationDeliveries = pgTable("status_page_notification_deliveries", {
  id: uuid("id").primaryKey().$defaultFn(() => sql`uuidv7()`),
  eventId: uuid("event_id").notNull().references(() => statusPageNotificationEvents.id, { onDelete: "cascade" }),
  subscriberId: uuid("subscriber_id").notNull().references(() => statusPageSubscribers.id, { onDelete: "cascade" }),
  mode: varchar("mode", { length: 50 }).notNull(),
  status: varchar("status", { length: 20 }).default("pending").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  leasedUntil: timestamp("leased_until", { withTimezone: true }),
  enqueuedAt: timestamp("enqueued_at", { withTimezone: true }),
  lastError: text("last_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({ recipientUnique: uniqueIndex("status_page_notification_delivery_recipient_idx").on(table.eventId, table.subscriberId), subscriberIdx: index("status_page_notification_deliveries_subscriber_idx").on(table.subscriberId), pendingIdx: index("status_page_notification_deliveries_pending_idx").on(table.updatedAt).where(sql`${table.status} = 'pending'`), enqueueIdx: index("status_page_notification_deliveries_enqueue_idx").on(table.enqueuedAt).where(sql`${table.status} = 'pending'`), retentionIdx: index("status_page_notification_deliveries_retention_idx").on(table.updatedAt).where(sql`${table.status} in ('delivered', 'failed', 'skipped')`) }));
