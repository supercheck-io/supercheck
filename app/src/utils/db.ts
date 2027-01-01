import { DrizzleQueryError } from "drizzle-orm/errors";
import { PgPreparedQuery } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";
import { drizzleLogger } from "@/lib/logger/drizzle-logger";
import { logger } from "@/lib/logger/pino-config";
import { getSSLConfig } from "@/utils/db-ssl";
import { getDatabasePoolMax } from "@/utils/db-pool";

const connectionString =
  process.env.DATABASE_URL ||
  `postgres://${process.env.DB_USER || "postgres"}:${
    process.env.DB_PASSWORD || "postgres"
  }@${process.env.DB_HOST || "localhost"}:${process.env.DB_PORT || "5432"}/${
    process.env.DB_NAME || "supercheck"
  }`;

// Connection pool configuration for Next.js app with schedulers and API routes
// Docker production: Higher pool size to handle concurrent RSC requests
// See: https://github.com/porsager/postgres#connection-pool
//
// Budget app + worker pools, rollout overlap, and maintenance connections.
// Through a pooler, this sum consumes client slots; the provider's PostgreSQL
// max_connections is a separate backend limit. App schedulers share this pool.
const client = postgres(connectionString, {
  ssl: getSSLConfig(),
  // DATE()/to_char()/date_trunc() on timestamptz bucket by session zone: pin it so buckets are UTC days.
  connection: { TimeZone: "UTC" },
  max: getDatabasePoolMax(),
  // Open pages poll every 30 s: a 30 s idle timeout closed the pool between polls, so each poll paid a fresh TLS
  // connection to the database on its first query (0.5-1 s). Keep idle connections for 4 minutes.
  idle_timeout: parseInt(process.env.DB_IDLE_TIMEOUT || "240", 10),
  connect_timeout: parseInt(process.env.DB_CONNECT_TIMEOUT || "10", 10), // Default: 10 seconds
  max_lifetime: parseInt(process.env.DB_MAX_LIFETIME || "1800", 10), // Default: 30 minutes (in seconds)
});

export const postgresClient = client;

/** What a user reads when a query fails. */
const QUERY_FAILED_MESSAGE = "Something went wrong. Try again.";

// Drizzle writes a failed query's values (session and reset tokens, emails) into the error's message, and many callers log
// what they catch. Every query runs through this method, which needs the values only for that and for a cache we do not use.
(PgPreparedQuery.prototype as unknown as {
  queryWithCache: (sql: string, values: unknown[], run: () => Promise<unknown>) => Promise<unknown>;
}).queryWithCache = async (sql, _values, run) => {
  try {
    return await run();
  } catch (e) {
    const error = e as Error & { code?: string; detail?: string; where?: string };
    // PostgreSQL's own copies of the values: "Key (email)=(...) already exists.", and an excerpt of unreadable JSON.
    delete error.detail;
    delete error.where;
    const failed = new DrizzleQueryError(sql, [], error);
    // Many callers answer with a caught error's message, and some log nothing else: the SQL goes to the log here, and
    // stays in the error's `query`.
    logger.warn({ query: sql.slice(0, 2000), code: error.code }, "Database query failed");
    failed.name = "DrizzleQueryError";
    failed.message = QUERY_FAILED_MESSAGE;
    throw failed;
  }
};

// Use custom Pino logger for Drizzle queries
// In development: use Pino logger (controlled by LOG_DB_QUERIES env var)
// In production: disable query logging for performance
const isDevelopment = process.env.NODE_ENV === "development";
export const db = drizzle(client, {
  schema,
  logger: isDevelopment ? drizzleLogger : false,
});
