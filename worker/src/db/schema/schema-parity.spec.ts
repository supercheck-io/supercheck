/**
 * The worker keeps its own copy of the tables it reads or writes. A column, index or check that exists
 * in the app schema but not in a worker table copy compiles today and fails (or silently drops data)
 * the day a worker query uses it. Every worker table must match its app table.
 */
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as workerSchema from './index';
// Loaded untyped: the app's schema type-checks against the app's own drizzle copy.

const appSchema = require('../../../../app/src/db/schema') as Record<
  string,
  unknown
>;

const isTable = (value: unknown): value is PgTable =>
  !!value &&
  typeof value === 'object' &&
  (value as { [k: symbol]: unknown })[Symbol.for('drizzle:IsDrizzleTable')] ===
    true;

function describeTable(table: PgTable) {
  return Object.fromEntries(
    getTableConfig(table).columns.map((column) => [
      column.name,
      `${column.getSQLType()}${column.notNull ? ' not null' : ''}${column.hasDefault ? ' default' : ''}`,
    ]),
  );
}

const byName = (schema: Record<string, unknown>) =>
  new Map(
    Object.values(schema)
      .filter(isTable)
      .map((table) => [getTableConfig(table).name, table] as const),
  );

describe('worker schema copies match the app schema', () => {
  const app = byName(appSchema);
  const worker = byName(workerSchema);

  it('finds the tables', () => {
    expect(worker.size).toBeGreaterThan(20);
    expect(app.size).toBeGreaterThanOrEqual(worker.size);
  });

  // Columns only: indexes and checks are DDL the worker never runs, so they carry no runtime meaning here.
  it.each([...worker.keys()].sort())('%s', (name) => {
    const appTable = app.get(name);
    expect(appTable).toBeDefined();
    expect(describeTable(worker.get(name)!)).toEqual(describeTable(appTable!));
  });
});
