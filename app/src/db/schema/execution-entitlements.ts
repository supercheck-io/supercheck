import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization } from "./organization";

export const executionEntitlements = pgTable(
  "execution_entitlements",
  {
    organizationId: uuid("organization_id")
      .primaryKey()
      .references(() => organization.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    runningCapacity: integer("running_capacity").notNull().default(1),
    queuedCapacity: integer("queued_capacity").notNull().default(5),
    k6MaxVus: integer("k6_max_vus").notNull().default(5),
    playwrightBudgetMs: bigint("playwright_budget_ms", { mode: "number" })
      .notNull()
      .default(60000000),
    playwrightUsedMs: bigint("playwright_used_ms", { mode: "number" })
      .notNull()
      .default(0),
    /** Load-test allowance in virtual-user milliseconds (VUs x run time); 45,000,000 = 750 VU-minutes. */
    k6BudgetVuMs: bigint("k6_budget_vu_ms", { mode: "number" })
      .notNull()
      .default(45000000),
    k6UsedVuMs: bigint("k6_used_vu_ms", { mode: "number" })
      .notNull()
      .default(0),
    maxMonitors: integer("max_monitors").notNull().default(5),
    minCheckIntervalMinutes: integer("min_check_interval_minutes")
      .notNull()
      .default(5),
    maxStatusPages: integer("max_status_pages").notNull().default(2),
    maxStatusPageSubscribers: integer("max_status_page_subscribers")
      .notNull()
      .default(50),
    maxTeamMembers: integer("max_team_members").notNull().default(3),
    maxProjects: integer("max_projects").notNull().default(3),
    sreInvestigationUnits: integer("sre_investigation_units")
      .notNull()
      .default(5),
    aiCredits: integer("ai_credits").notNull().default(100),
    /** When the trial began. Extending expires_at must not move the window the allowances are counted in. */
    trialStartedAt: timestamp("trial_started_at", { withTimezone: true }),
    /** Set once the trial-end job has paused and archived the organization's resources. */
    lifecycleEndedAt: timestamp("lifecycle_ended_at", { withTimezone: true }),
    /** Set when the matching reminder email was sent, so each is sent at most once. The midway email is no longer sent; its column keeps the history. */
    midwayNotifiedAt: timestamp("midway_notified_at", { withTimezone: true }),
    endingNotifiedAt: timestamp("ending_notified_at", { withTimezone: true }),
    endedNotifiedAt: timestamp("ended_notified_at", { withTimezone: true }),
    /** Welcome email at trial start and the day-3 tip; each is sent once. */
    welcomeNotifiedAt: timestamp("welcome_notified_at", { withTimezone: true }),
    day3TipNotifiedAt: timestamp("day3_tip_notified_at", { withTimezone: true }),
  /** Set when the usage email for 50% / 100% of the browser-minute allowance was sent, so each goes out once. */
  browserHalfNotifiedAt: timestamp("browser_half_notified_at", { withTimezone: true }),
  browserFullNotifiedAt: timestamp("browser_full_notified_at", { withTimezone: true }),
  },
  (table) => [
    index("execution_entitlements_open_expiry_idx")
      .on(table.expiresAt)
      .where(sql`${table.lifecycleEndedAt} IS NULL`),
    check(
      "execution_entitlements_limits_check",
      sql`${table.runningCapacity} > 0 AND ${table.queuedCapacity} > 0 AND ${table.k6MaxVus} BETWEEN 1 AND 5 AND ${table.playwrightBudgetMs} > 0 AND ${table.playwrightUsedMs} >= 0 AND ${table.maxMonitors} >= 0 AND ${table.minCheckIntervalMinutes} >= 1 AND ${table.maxStatusPages} >= 0 AND ${table.maxStatusPageSubscribers} >= 0 AND ${table.maxTeamMembers} >= 1 AND ${table.maxProjects} >= 1 AND ${table.sreInvestigationUnits} >= 0 AND ${table.aiCredits} >= 0`,
    ),
    check(
      "execution_entitlements_k6_budget_check",
      sql`${table.k6BudgetVuMs} > 0 AND ${table.k6UsedVuMs} >= 0`,
    ),
  ],
);

export const executionReservations = pgTable(
  "execution_reservations",
  {
    runId: text("run_id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"playwright" | "k6">().notNull(),
    tier: text("tier").$type<"paid" | "trial">().notNull(),
    reservedMs: bigint("reserved_ms", { mode: "number" }).notNull(),
    usedMs: bigint("used_ms", { mode: "number" }).notNull().default(0),
    /** Virtual users of a limited load test, set once its workload is parsed; 0 for browser runs. */
    vus: integer("vus").notNull().default(0),
    ownerToken: uuid("owner_token").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Crash safety: a row whose lease lapsed no longer holds capacity.
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
    }).notNull(),
  },
  (table) => [
    index("execution_reservations_finished_idx")
      .on(table.finishedAt)
      .where(sql`${table.finishedAt} IS NOT NULL`),
    index("execution_reservations_active_idx")
      .on(table.organizationId)
      .where(sql`${table.finishedAt} IS NULL`),
    check(
      "execution_reservations_values_check",
      sql`${table.kind} IN ('playwright', 'k6') AND ${table.tier} IN ('paid', 'trial') AND ${table.reservedMs} >= 0 AND ${table.usedMs} >= 0`,
    ),
    index("execution_reservations_organization_id_idx").on(table.organizationId),
  ],
);

export const executionTargetDomains = pgTable(
  "execution_target_domains",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    hostname: text("hostname").notNull(),
    verificationToken: text("verification_token").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedUntil: timestamp("verified_until", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("execution_target_domains_org_host_key").on(
      table.organizationId,
      table.hostname,
    ),
  ],
);

/** Values from before the move to the Free plan. */
export type FreePlanPreviousSettings = {
  frequencyMinutes?: number;
  locations?: string[];
  customDomain?: string;
};

export const trialSuspensions = pgTable(
  "trial_suspensions",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    resourceType: text("resource_type")
      .$type<"monitor" | "status_page" | "monitor_settings" | "status_page_domain">()
      .notNull(),
    resourceId: uuid("resource_id").notNull(),
    previousStatus: text("previous_status").notNull(),
    /** What the Free plan changed on a resource it kept running (the `_settings` and `_domain` types), so an upgrade puts it back. */
    previousSettings: jsonb("previous_settings").$type<FreePlanPreviousSettings>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("trial_suspensions_resource_key").on(
      table.resourceType,
      table.resourceId,
    ),
    index("trial_suspensions_org_idx").on(table.organizationId),
    check(
      "trial_suspensions_type_check",
      sql`${table.resourceType} IN ('monitor', 'status_page', 'monitor_settings', 'status_page_domain')`,
    ),
  ],
);
