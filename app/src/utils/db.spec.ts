/** @jest-environment node */
// Nothing listens on this port, so every query fails.
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:1/x";

import { eq, sql } from "drizzle-orm";
import { PgPreparedQuery } from "drizzle-orm/pg-core";
import { inspect } from "node:util";
import { session } from "@/db/schema";

const { db, postgresClient } = jest.requireActual<typeof import("./db")>("./db");
const byToken = eq(session.token, "tok_secret");

afterAll(() => postgresClient.end({ timeout: 0 }));

it.each<[string, () => PromiseLike<unknown>]>([
  ["a select", () => db.select().from(session).where(byToken)],
  ["an update", () => db.update(session).set({ userAgent: "agent_secret" }).where(byToken)],
  ["a relational query", () => db.query.session.findFirst({ where: byToken })],
  ["raw SQL", () => db.execute(sql`select 1 from session where token = ${"tok_secret"}`)],
])("keeps the values of a failed query out of its error: %s", async (_name, query) => {
  const error = await query().then(() => undefined, (e: Error & { cause: { code: string } }) => e);
  expect(error?.message).toMatch(/^Failed query: [^]*\$1/);
  expect(error?.cause.code).toBe("ECONNREFUSED");
  expect(inspect(error, { depth: 10, showHidden: true })).not.toContain("_secret");
});

it("keeps the values that PostgreSQL names itself out of the error, and its code and constraint in", async () => {
  const duplicate = Object.assign(new Error("duplicate key value violates unique constraint"), {
    code: "23505", constraint_name: "user_email_unique", detail: "Key (email)=(mail_secret) already exists.",
    where: 'JSON data, line 1: {"password":"json_secret',
  });
  const { queryWithCache } = PgPreparedQuery.prototype as unknown as {
    queryWithCache: (sql: string, values: unknown[], run: () => Promise<unknown>) => Promise<unknown>;
  };
  const error = await queryWithCache("insert into t values ($1)", ["mail_secret"], () => Promise.reject(duplicate)).catch((e: Error) => e);
  expect(error).toMatchObject({ cause: { code: "23505", constraint_name: "user_email_unique" } });
  expect(inspect(error, { depth: 10, showHidden: true })).not.toContain("_secret");
});
