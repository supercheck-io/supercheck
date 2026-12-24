import { isNull, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * WHERE condition for a save that sends the `updatedAt` it loaded (null: never updated), so it does not overwrite a
 * newer change. No condition when the client did not send one.
 */
export function unchangedSince(updatedAt: PgColumn, expected: string | null | undefined): SQL | undefined {
  if (expected === undefined) return undefined;
  if (expected === null) return isNull(updatedAt);
  // Clients read milliseconds; the column holds microseconds.
  return sql`date_trunc('milliseconds', ${updatedAt}) = ${new Date(expected).toISOString()}::timestamptz`;
}
