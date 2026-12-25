/** @jest-environment node */
// Nothing listens on this port, so every query fails.
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:1/x";

import { eq, sql } from "drizzle-orm";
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
