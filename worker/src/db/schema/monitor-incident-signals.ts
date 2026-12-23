/* Outbox of incident signals from the monitor-control process; mirrors app/src/db/schema/monitor-incident-signals.ts. */
import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { monitors } from './monitor';

export const monitorIncidentSignals = pgTable(
  'monitor_incident_signals',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'failure' | 'recovery'>().notNull(),
    message: text('message'),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    signalIdx: uniqueIndex('monitor_incident_signals_signal_idx').on(
      table.monitorId,
      table.kind,
      table.observedAt,
    ),
    createdAtIdx: index('monitor_incident_signals_created_at_idx').on(
      table.createdAt,
    ),
  }),
);
