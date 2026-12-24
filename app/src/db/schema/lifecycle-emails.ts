import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { organization } from "./organization";

export type LifecycleEmailStatus = "claimed" | "sent" | "skipped" | "failed";

/** One row per person, organization and lifecycle email: claimed before sending, so it goes out at most once. */
export const lifecycleEmails = pgTable(
  "lifecycle_emails",
  {
    id: uuid("id").primaryKey().$defaultFn(() => sql`uuidv7()`),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** Null for an email to someone without an organization. */
    organizationId: uuid("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status").$type<LifecycleEmailStatus>().notNull(),
    /** Why it was skipped or failed; never holds an address. */
    reason: text("reason"),
    attempts: integer("attempts").notNull().default(1),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("lifecycle_emails_user_org_kind_key").on(table.userId, table.organizationId, table.kind).nullsNotDistinct(),
    index("lifecycle_emails_organization_idx").on(table.organizationId),
    check("lifecycle_emails_status_check", sql`${table.status} IN ('claimed', 'sent', 'skipped', 'failed')`),
  ],
);

/** People who opted out of setup reminders and tips; emails about the account still go out. */
export const emailOptOuts = pgTable("email_opt_outs", {
  userId: uuid("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  optedOutAt: timestamp("opted_out_at", { withTimezone: true }).notNull().defaultNow(),
});
