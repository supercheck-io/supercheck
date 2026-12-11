import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { user } from "./auth";

/** How a user found Supercheck: the campaign tags of the signup link and the optional "how did you hear" answer. */
export const userAttribution = pgTable("user_attribution", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  source: text("source"),
  medium: text("medium"),
  campaign: text("campaign"),
  content: text("content"),
  term: text("term"),
  referrerHost: text("referrer_host"),
  /** One of HEARD_ABOUT_OPTIONS; set once. */
  heardAbout: text("heard_about"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
