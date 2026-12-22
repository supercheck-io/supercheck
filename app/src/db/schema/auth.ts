/* ================================
   AUTH SCHEMA
   -------------------------------
   Tables required by better-auth, modified to use UUIDs.
   Using UUIDv7 for time-ordered IDs with better indexing performance (PostgreSQL 18+).
=================================== */

import {
  pgTable,
  text,
  timestamp,
  uuid,
  boolean,
  index,
  uniqueIndex,
  integer,
  jsonb,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// Import tables for foreign key references
// Note: These circular imports are safe because Drizzle uses lazy evaluation
import { organization, projects } from "./organization";
import { jobs } from "./job";

/**
 * Stores user information for authentication and identification.
 */
export const user = pgTable(
  "user",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    trialGrantedAt: timestamp("trial_granted_at", { withTimezone: true }),
    image: text("image"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    role: text("role"),
    banned: boolean("banned"),
    banReason: text("ban_reason"),
    banExpires: timestamp("ban_expires", { withTimezone: true }),
    // Better Auth twoFactor plugin: set only after the first code is verified.
    twoFactorEnabled: boolean("two_factor_enabled").default(false),
  },
  (table) => ({
    roleCanonicalCheck: check(
      "user_role_canonical_check",
      sql`${table.role} IS NULL OR ${table.role} IN ('super_admin', 'project_viewer')`
    ),
    // Gmail trial alias lookup (setup-defaults route): the exact expressions it filters on, trial holders only.
    gmailTrialKeyIdx: index("user_gmail_trial_key_idx")
      .on(sql`(replace(split_part(split_part(lower(${table.email}), '@', 1), '+', 1), '.', ''))`)
      .where(sql`${table.trialGrantedAt} IS NOT NULL AND split_part(lower(${table.email}), '@', 2) IN ('gmail.com', 'googlemail.com')`),
  })
);

/**
 * Manages user sessions for authentication.
 */
export const session = pgTable(
  "session",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    activeOrganizationId: uuid("active_organization_id").references(
      () => organization.id,
      { onDelete: "set null" }
    ),
    activeProjectId: uuid("active_project_id").references(() => projects.id, { onDelete: "set null" }),
    impersonatedBy: text("impersonated_by"),
  },
  (table) => ({
    // Index on user_id for fast session lookups by user
    userIdIdx: index("session_user_id_idx").on(table.userId),
    // Index on expires_at for efficient session cleanup queries
    expiresAtIdx: index("session_expires_at_idx").on(table.expiresAt),
    // Index on active_organization_id for context switching
    activeOrgIdx: index("session_active_org_idx").on(
      table.activeOrganizationId
    ),
    sessionActiveProjectIdIdx: index("session_active_project_id_idx").on(table.activeProjectId),
  })
);

/**
 * Stores provider-specific account information for OAuth.
 */
export const account = pgTable(
  "account",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    accountId: text("account_id"),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    // Index on user_id for fast account lookups by user
    userIdIdx: index("account_user_id_idx").on(table.userId),
    // Composite index for provider-based lookups
    providerAccountIdx: index("account_provider_account_idx").on(
      table.providerId,
      table.accountId
    ),
  })
);

/**
 * Stores tokens for email verification or password resets.
 */
export const verification = pgTable(
  "verification",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    // Index on identifier for fast verification lookups
    identifierIdx: index("verification_identifier_idx").on(table.identifier),
    // Index on expires_at for cleanup queries
    expiresAtIdx: index("verification_expires_at_idx").on(table.expiresAt),
  })
);

/**
 * Authenticator-app second factor (Better Auth twoFactor plugin). The secret and backup codes are encrypted with
 * BETTER_AUTH_SECRET by the plugin; property names must match the plugin's schema.
 */
export const twoFactor = pgTable(
  "two_factor",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    // Not a plugin column: the 30-second step of the last accepted authenticator code, so a code works once.
    lastTotpStep: integer("last_totp_step"),
  },
  (table) => ({
    // The plugin flags `secret` as indexed, but nothing looks a row up by its encrypted secret.
    userIdIdx: uniqueIndex("two_factor_user_id_idx").on(table.userId), // One factor per user.
  })
);

/**
 * Manages API keys for programmatic access.
 */
export const apikey = pgTable(
  "apikey",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    // @better-auth/api-key v1.6.0 renamed userId -> referenceId.
    // The DB column stays as 'user_id' for backward compatibility.
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"),
    prefix: text("prefix"),
    key: text("key").notNull().unique(),
    referenceId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    refillInterval: text("refill_interval"),
    refillAmount: text("refill_amount"),
    lastRefillAt: timestamp("last_refill_at", { withTimezone: true }),
    enabled: boolean("enabled").default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").default(true),
    rateLimitTimeWindow: text("rate_limit_time_window").default("60"),
    rateLimitMax: text("rate_limit_max").default("100"),
    requestCount: text("request_count"),
    remaining: text("remaining"),
    lastRequest: timestamp("last_request", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    permissions: jsonb("permissions").$type<string[]>(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  },
  (table) => ({
    // Index on config_id for api-key plugin lookups
    configIdIdx: index("apikey_config_id_idx").on(table.configId),
    // Index on user_id (referenceId) for listing user's API keys
    userIdIdx: index("apikey_user_id_idx").on(table.referenceId),
    // Index on project_id for project-scoped API keys
    projectIdIdx: index("apikey_project_id_idx").on(table.projectId),
    // Index on job_id for job-specific API keys
    jobIdIdx: index("apikey_job_id_idx").on(table.jobId),
    // Partial index for enabled keys only (most common query)
    enabledIdx: index("apikey_enabled_idx").on(table.enabled).where(sql`enabled = true`),
    // Index on expires_at for cleanup queries
    expiresAtIdx: index("apikey_expires_at_idx").on(table.expiresAt),
  })
);

/**
 * Auth schema export for better-auth drizzle adapter
 */
export const authSchema = {
  user,
  session,
  account,
  verification,
  twoFactor,
  apikey,
  apiKey: apikey,
};
