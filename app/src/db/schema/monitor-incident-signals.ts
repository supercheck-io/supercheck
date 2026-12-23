/*
 * Outbox of incident signals from the monitor-control process, which has no queue access.
 *
 * The worker writes one row per failure or recovery it signals (worker/src/monitor-control/incident-signal-outbox.service.ts);
 * the app's incident sweep queues each for incident tracking and stamps processed_at. Purged by age (telemetry-retention.ts).
 */
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { monitors } from "./monitor";

export const monitorIncidentSignals = pgTable(
  "monitor_incident_signals",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"failure" | "recovery">().notNull(),
    /** Failures only: the alert text shown on the incident. */
    message: text("message"),
    /** When the check behind the signal ran. */
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    // One row per signal, so a redelivered cycle adds nothing; also serves the monitor FK cascade.
    signalIdx: uniqueIndex("monitor_incident_signals_signal_idx").on(table.monitorId, table.kind, table.observedAt),
    createdAtIdx: index("monitor_incident_signals_created_at_idx").on(table.createdAt),
    kindCheck: check("monitor_incident_signals_kind_check", sql`${table.kind} IN ('failure', 'recovery')`),
  }),
);
