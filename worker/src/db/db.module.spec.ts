import { inspect } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { PgPreparedQuery } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres = require('postgres');
import './db.module';
import * as schema from './schema';

type Query = (
  sql: string,
  values: unknown[],
  run: () => Promise<unknown>,
) => Promise<unknown>;

describe('the error of a failed query', () => {
  // Nothing listens on this port, so every query fails.
  const client = postgres('postgres://u:p@127.0.0.1:1/x');
  const db = drizzle(client, { schema });
  afterAll(() => client.end({ timeout: 0 }));

  it.each<[string, () => PromiseLike<unknown>]>([
    [
      'an update',
      () =>
        db
          .update(schema.runs)
          .set({ errorDetails: 'output_secret' })
          .where(eq(schema.runs.id, 'id_secret')),
    ],
    ['raw SQL', () => db.execute(sql`select ${'raw_secret'}`)],
  ])('keeps the statement and drops the values: %s', async (_name, query) => {
    const error = await Promise.resolve(query()).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/^Failed query: [^]*\$1/);
    expect(inspect(error, { depth: 10 })).not.toContain('_secret');
  });

  it('drops the values that PostgreSQL names itself, not the code', async () => {
    const { queryWithCache } = PgPreparedQuery.prototype as unknown as {
      queryWithCache: Query;
    };
    const duplicate = Object.assign(new Error('duplicate key value'), {
      code: '23505',
      detail: 'Key (email)=(mail_secret) already exists.',
      where: 'JSON data, line 1: {"password":"json_secret',
    });
    const error = await queryWithCache('insert', ['mail_secret'], () =>
      Promise.reject(duplicate),
    ).catch((e: Error) => e);
    expect(error).toMatchObject({ cause: { code: '23505' } });
    expect(inspect(error, { depth: 10 })).not.toContain('_secret');
  });
});
