import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { session, user } from "./auth";
import { projects } from "./organization";

/** Which incidents of a project make this phone ring: all, SEV1 and SEV2 only, or none. */
export const MOBILE_ALERT_LEVELS = ["all", "high", "off"] as const;
export type MobileAlertLevel = (typeof MOBILE_ALERT_LEVELS)[number];

/**
 * A phone signed in to the mobile app. It lives and dies with its session: signing out, a password reset or
 * "sign out other devices" deletes the session row and, by cascade, the phone, so no alert is sent to it again.
 */
export const mobileDevices = pgTable(
  "mobile_devices",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    /** Self-reported by the phone; display only. */
    name: varchar("name", { length: 80 }).notNull(),
    platform: varchar("platform", { length: 10 }).$type<"ios" | "android">().notNull(),
    appVersion: varchar("app_version", { length: 32 }),
    /** Expo push token. Null until the person allows notifications, and again once Expo reports the token dead. */
    pushToken: varchar("push_token", { length: 200 }),
    /** SEV1 and SEV2 may break through silent mode where the operating system allows it. */
    breakThrough: boolean("break_through").notNull().default(true),
    /** The phone lets urgent alerts through silent mode and Do Not Disturb. On iOS that is the critical alerts grant; without it they are sent as time-sensitive. */
    criticalAllowed: boolean("critical_allowed").notNull().default(false),
    jobFailures: boolean("job_failures").notNull().default(true),
    /** Keep names out of the notification text, for a phone whose lock screen others can read. */
    hideDetails: boolean("hide_details").notNull().default(false),
    quietHours: boolean("quiet_hours").notNull().default(false),
    /** Minutes after midnight in `timezone`; a range may cross midnight. */
    quietStart: smallint("quiet_start").notNull().default(1320),
    quietEnd: smallint("quiet_end").notNull().default(420),
    timezone: varchar("timezone", { length: 64 }).notNull().default("UTC"),
    /** Project id to alert level; a project that is not listed alerts for everything. */
    projectLevels: jsonb("project_levels").$type<Record<string, MobileAlertLevel>>().notNull().default({}),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastPushAt: timestamp("last_push_at", { withTimezone: true }),
    /** When the phone was last told that it will be signed out unless someone opens the app. */
    signOutWarnedAt: timestamp("sign_out_warned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index("mobile_devices_user_id_idx").on(table.userId),
    sessionUidx: uniqueIndex("mobile_devices_session_id_uidx").on(table.sessionId),
    pushTokenUidx: uniqueIndex("mobile_devices_push_token_uidx").on(table.pushToken),
    platformCheck: check("mobile_devices_platform_check", sql`platform IN ('ios', 'android')`),
    quietCheck: check(
      "mobile_devices_quiet_check",
      sql`quiet_start BETWEEN 0 AND 1439 AND quiet_end BETWEEN 0 AND 1439`,
    ),
  }),
);

export const MOBILE_ALERT_KINDS = ["incident", "job", "monitor"] as const;
export type MobileAlertKind = (typeof MOBILE_ALERT_KINDS)[number];

/**
 * What the app shows under Alerts, one row per person and event for 7 days.
 */
export const mobileAlerts = pgTable(
  "mobile_alerts",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: varchar("kind", { length: 12 }).$type<MobileAlertKind>().notNull(),
    event: varchar("event", { length: 32 }).notNull(),
    /** The incident, run or monitor to open. No foreign key: the target can be deleted before the alert expires. */
    targetId: uuid("target_id").notNull(),
    title: varchar("title", { length: 200 }).notNull(),
    body: text("body").notNull(),
    severity: varchar("severity", { length: 10 }),
    dedupeKey: varchar("dedupe_key", { length: 200 }).notNull(),
    /** When it was handed to the push service; null for one that is only listed. */
    pushedAt: timestamp("pushed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userDedupeUidx: uniqueIndex("mobile_alerts_user_dedupe_uidx").on(table.userId, table.dedupeKey),
    userCreatedIdx: index("mobile_alerts_user_created_idx").on(table.userId, table.createdAt),
    projectIdx: index("mobile_alerts_project_id_idx").on(table.projectId),
    createdIdx: index("mobile_alerts_created_at_idx").on(table.createdAt),
    kindCheck: check("mobile_alerts_kind_check", sql`kind IN ('incident', 'job', 'monitor')`),
  }),
);

/** One attempt at a time per phone. A crashed sender's lease expires, accepted tickets survive queue failures. */
export const mobileDeliveries = pgTable(
  "mobile_deliveries",
  {
    id: uuid("id").primaryKey().$defaultFn(() => sql`uuidv7()`),
    alertId: uuid("alert_id").notNull().references(() => mobileAlerts.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").notNull().references(() => mobileDevices.id, { onDelete: "cascade" }),
    claim: uuid("claim"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ticketId: text("ticket_id"),
    tokenHash: text("token_hash"),
  },
  table => ({
    phone: uniqueIndex("mobile_deliveries_alert_device_uidx").on(table.alertId, table.deviceId),
    device: index("mobile_deliveries_device_idx").on(table.deviceId),
    receipts: index("mobile_deliveries_receipts_idx").on(table.sentAt).where(sql`ticket_id IS NOT NULL`),
  }),
);

export type MobileDevice = typeof mobileDevices.$inferSelect;
export type MobileAlert = typeof mobileAlerts.$inferSelect;
