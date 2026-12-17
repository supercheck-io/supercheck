/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const databaseName = `clear_pending_webhook_secrets_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const migration = readFileSync(join(__dirname, "0108_clear_pending_webhook_secrets.sql"), "utf8");

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  await client.unsafe(`
    CREATE TABLE status_page_subscribers (
      id text PRIMARY KEY, mode text, webhook_secret_encrypted text,
      verified_at timestamptz, purge_at timestamptz, quarantined_at timestamptz
    );
  `);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("clears the secret of pending webhook rows only", async () => {
  await client.unsafe(`
    INSERT INTO status_page_subscribers (id, mode, webhook_secret_encrypted, verified_at, purge_at, quarantined_at) VALUES
      ('pending', 'webhook', 's', NULL, NULL, NULL),
      ('verified', 'webhook', 's', now(), NULL, NULL),
      ('quarantined', 'webhook', 's', NULL, NULL, now()),
      ('unsubscribed', 'webhook', 's', NULL, now(), NULL),
      ('slack', 'slack', 's', NULL, NULL, NULL);
  `);
  await client.unsafe(migration);
  const rows = await client`SELECT id, webhook_secret_encrypted AS secret FROM status_page_subscribers`;
  const secret = Object.fromEntries(rows.map((r) => [r.id, r.secret]));
  expect(secret).toEqual({ pending: null, verified: "s", quarantined: "s", unsubscribed: "s", slack: "s" });
});
