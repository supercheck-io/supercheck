import { Module, Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { PgPreparedQuery } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
const postgres = require('postgres');
import * as schema from './schema';
import { getSSLConfig } from './db-ssl';
import { DB_PROVIDER_TOKEN } from './db.constants';
import { DbService } from './db.service';
import { getDatabasePoolMax } from './db-pool';

/**
 * Shared Drizzle ORM provider — creates a SINGLE connection pool for the
 * entire worker process. All modules (Execution, K6, Monitor, Health) share
 * this pool through NestJS dependency injection.
 *
 * Connection pool sizing:
 *   DB_POOL_MAX × number_of_worker_replicas < PgBouncer client limit
 *   Default: 10 connections per worker replica
 */
const drizzleProvider: Provider = {
  provide: DB_PROVIDER_TOKEN,
  inject: [ConfigService],
  useFactory: (configService: ConfigService) => {
    const connectionString = configService.get<string>('DATABASE_URL');
    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is not set!');
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
    const client = postgres(connectionString, {
      ssl: getSSLConfig(),
      connection: { TimeZone: 'UTC' }, // UTC day bucketing for timestamptz columns
      max: getDatabasePoolMax(),
      idle_timeout: parseInt(process.env.DB_IDLE_TIMEOUT || '30', 10),
      connect_timeout: parseInt(process.env.DB_CONNECT_TIMEOUT || '10', 10),
      max_lifetime: parseInt(process.env.DB_MAX_LIFETIME || '1800', 10),
      prepare:
        process.env.DB_PREPARE != null
          ? process.env.DB_PREPARE !== 'false'
          : process.env.NODE_ENV === 'production',
    });

    return drizzle(client, { schema });
  },
};

// Same rule as the app's src/utils/db.ts: the error of a failed query must not hold its values (results, script output,
// addresses), because many callers log what they catch. Every query runs through this method.
(
  PgPreparedQuery.prototype as unknown as {
    queryWithCache: (
      sql: string,
      values: unknown[],
      run: () => Promise<unknown>,
    ) => Promise<unknown>;
  }
).queryWithCache = async (sql, _values, run) => {
  try {
    return await run();
  } catch (e) {
    const error = e as Error & { detail?: string; where?: string };
    delete error.detail;
    delete error.where;
    throw new DrizzleQueryError(sql, [], error);
  }
};

@Module({
  providers: [drizzleProvider, DbService],
  exports: [drizzleProvider, DbService],
})
export class DbModule {}
