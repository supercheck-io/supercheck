/** @jest-environment node */
/**
 * Migration and seed contract against a real, disposable PostgreSQL database.
 *
 * A mocked `postgres` client cannot prove that migrations apply to an empty
 * database, that seeds land, or that a second deploy is a no-op. This suite
 * creates its own throwaway database, runs the real `scripts/db-migrate.js`
 * entrypoint against it and drops it afterwards.
 *
 * Run explicitly (kept out of `npm test` because it needs PostgreSQL):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres npm run test:db
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { withMigrationTimeouts } from "../../scripts/migration-lock";

const execFileAsync = promisify(execFile);

const APP_ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS_DIR = path.join(APP_ROOT, "src/db/migrations");

const maintenanceUrl = process.env.TEST_DATABASE_URL;
if (!maintenanceUrl) {
  throw new Error(
    "TEST_DATABASE_URL is required for database integration tests. " +
      "Example: TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres npm run test:db",
  );
}

const databaseName = `supercheck_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const expectedMigrations = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql")).length;

let maintenanceClient: ReturnType<typeof postgres>;
let databaseUrl: string;

async function runMigrations(): Promise<void> {
  await execFileAsync(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      // The migration script enforces verify-full TLS unless self-hosted, which
      // a disposable local container does not offer.
      SELF_HOSTED: "true",
      NODE_ENV: "test",
    },
    timeout: 90_000,
  });
}

beforeAll(async () => {
  maintenanceClient = postgres(maintenanceUrl, { max: 1, onnotice: () => {} });
  await maintenanceClient.unsafe(`CREATE DATABASE "${databaseName}"`);

  const target = new URL(maintenanceUrl);
  target.pathname = `/${databaseName}`;
  databaseUrl = target.toString();
});

afterAll(async () => {
  if (!maintenanceClient) return;
  await maintenanceClient.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenanceClient.end({ timeout: 5 });
});

describe("database migrations and seeds", () => {
  it(
    "applies every migration to an empty database and records it",
    async () => {
      await runMigrations();

      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        const [{ count }] = await db<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM "__drizzle_migrations"
        `;
        expect(count).toBe(expectedMigrations);

        const tables = await db<{ table_name: string }[]>`
          SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public'
        `;
        const names = new Set(tables.map((row) => row.table_name));
        for (const required of [
          "organization",
          "monitor_results",
          "execution_usage_receipts",
          "usage_events",
          "sre_investigation_runs",
          "status_pages",
        ]) {
          expect(names).toContain(required);
        }
      } finally {
        await db.end({ timeout: 5 });
      }
    },
    120_000,
  );

  it(
    "adds the invitation.created_at column Better Auth 1.7 requires, defaulted so older writers keep working",
    async () => {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        const [column] = await db<
          { data_type: string; is_nullable: string; column_default: string | null }[]
        >`
          SELECT data_type, is_nullable, column_default FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'invitation'
            AND column_name = 'created_at'
        `;
        expect(column).toBeDefined();
        expect(column.data_type).toBe("timestamp with time zone");
        expect(column.is_nullable).toBe("NO");
        expect(column.column_default).toMatch(/now\(\)/i);

        // The invite route inserts without created_at; the default must fill it.
        const [{ id: userId }] = await db<{ id: string }[]>`
          INSERT INTO "user" (id, name, email)
          VALUES (${randomUUID()}, 'Invite Inviter', ${`inviter-${randomUUID()}@example.com`})
          RETURNING id
        `;
        const [{ id: organizationId }] = await db<{ id: string }[]>`
          INSERT INTO organization (id, name, slug, created_at)
          VALUES (${randomUUID()}, 'Invite Org', ${`invite-${randomUUID()}`}, now()) RETURNING id
        `;
        const [invitation] = await db<{ recent: boolean }[]>`
          INSERT INTO invitation (id, organization_id, email, role, expires_at, inviter_id)
          VALUES (${randomUUID()}, ${organizationId}, 'invitee@example.com', 'project_viewer',
                  now() + interval '1 day', ${userId})
          RETURNING created_at > now() - interval '1 minute' AS recent
        `;
        expect(invitation.recent).toBe(true);
      } finally {
        await db.end({ timeout: 5 });
      }
    },
    120_000,
  );

  it.each([null, { lock: "7s", statement: "90s" }])(
    "isolates historical migration timeouts from the next file and seeds (%j)",
    async (preset) => {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        await db.begin(async (tx) => {
          if (preset) {
            await tx`SELECT set_config('lock_timeout', ${preset.lock}, true),
                            set_config('statement_timeout', ${preset.statement}, true)`;
          }
          const read = () => tx`SELECT current_setting('lock_timeout') AS lock,
                                      current_setting('statement_timeout') AS statement`;
          const before = await read();
          await withMigrationTimeouts(tx, async () => {
            await tx`SAVEPOINT migration_statement`;
            await tx.unsafe("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'");
            await tx`RELEASE SAVEPOINT migration_statement`;
            expect(await read()).toEqual([{ lock: "5s", statement: "1min" }]);
          });
          expect(await read()).toEqual(before);
          await withMigrationTimeouts(tx, () => tx.unsafe(
            readFileSync(path.join(MIGRATIONS_DIR, "0035_invitation_created_at.sql"), "utf8"),
          ));
          expect(await read()).toEqual(before);
        });
      } finally {
        await db.end({ timeout: 5 });
      }
    },
  );
  // The migrator runs every migration in one transaction, so whatever timeouts 0035 applies must be
  // put back, including values the connection had set itself (RESET would discard those).
  it.each([
    ["the server defaults", null],
    ["timeouts the connection had set", { lock: "7s", statement: "90s" }],
  ])(
    "leaves the timeouts exactly as migration 0035 found them: %s",
    async (_name, preset) => {
      const sqlText = readFileSync(path.join(MIGRATIONS_DIR, "0035_invitation_created_at.sql"), "utf8");
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        const read = async (tx: postgres.TransactionSql) => {
          const [row] = await tx<{ lock: string; statement: string }[]>`
            SELECT current_setting('lock_timeout') AS lock,
                   current_setting('statement_timeout') AS statement
          `;
          return row;
        };
        const result = await db.begin(async (tx) => {
          if (preset) {
            await tx.unsafe(`SET lock_timeout = '${preset.lock}'`);
            await tx.unsafe(`SET statement_timeout = '${preset.statement}'`);
          }
          const before = await read(tx);
          await tx.unsafe(sqlText);
          return { before, after: await read(tx) };
        });
        expect(result.after).toEqual(result.before);
        // The values were really in force beforehand, so equality above is not vacuous.
        if (preset) expect(result.before).toEqual({ lock: "7s", statement: "90s" });
      } finally {
        await db.end({ timeout: 5 });
      }
    },
    120_000,
  );

  it(
    "seeds the plans the application bills against",
    async () => {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        const plans = await db<{ plan: string }[]>`
          SELECT plan FROM plan_limits ORDER BY plan
        `;
        const seeded = plans.map((row) => row.plan);
        expect(seeded).toEqual(expect.arrayContaining(["plus", "pro"]));

        const [{ count: pricingCount }] = await db<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM overage_pricing
        `;
        expect(pricingCount).toBeGreaterThan(0);
      } finally {
        await db.end({ timeout: 5 });
      }
    },
    120_000,
  );

  it(
    "accepts heartbeat monitors and warning alerts, and keeps heartbeat token hashes unique (B18)",
    async () => {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        const [{ id: organizationId }] = await db<{ id: string }[]>`
          INSERT INTO organization (id, name, slug, created_at)
          VALUES (${randomUUID()}, 'Heartbeat Org', ${`hb-${randomUUID()}`}, now()) RETURNING id
        `;
        const [{ id: projectId }] = await db<{ id: string }[]>`
          INSERT INTO projects (id, organization_id, name) VALUES (${randomUUID()}, ${organizationId}, 'HB') RETURNING id
        `;
        const insertMonitor = (type: string, hash: string | null) => db<{ id: string }[]>`
          INSERT INTO monitors (id, organization_id, project_id, name, type, target, heartbeat_token_hash)
          VALUES (${randomUUID()}, ${organizationId}, ${projectId}, 'm', ${type}, '', ${hash}) RETURNING id
        `;
        const [{ id: monitorId }] = await insertMonitor("heartbeat", "a".repeat(64));
        // Rows without a token (every other monitor) are outside the unique index.
        await insertMonitor("http_request", null);
        await insertMonitor("http_request", null);
        await expect(insertMonitor("heartbeat", "a".repeat(64))).rejects.toMatchObject({ code: "23505" });
        await expect(insertMonitor("made_up", null)).rejects.toMatchObject({ code: "23514" });

        const [{ type }] = await db<{ type: string }[]>`
          INSERT INTO alert_history (id, monitor_id, type, message, target, target_type, provider, status)
          VALUES (${randomUUID()}, ${monitorId}, 'monitor_warning', 'Late ping', '', 'monitor', 'email', 'sent') RETURNING type
        `;
        expect(type).toBe("monitor_warning");
        const [{ state }] = await db<{ state: unknown }[]>`SELECT heartbeat_state AS state FROM monitors WHERE id = ${monitorId}`;
        expect(state).toBeNull();
      } finally {
        await db.end({ timeout: 5 });
      }
    },
    120_000,
  );

  it(
    "is idempotent when the same deploy runs again",
    async () => {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        const before = await db<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM plan_limits
        `;

        await runMigrations();

        const [{ count: appliedAfter }] = await db<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM "__drizzle_migrations"
        `;
        const after = await db<{ count: number }[]>`
          SELECT COUNT(*)::int AS count FROM plan_limits
        `;

        expect(appliedAfter).toBe(expectedMigrations);
        expect(after[0].count).toBe(before[0].count);
      } finally {
        await db.end({ timeout: 5 });
      }
    },
    120_000,
  );

  describe("while a backup or another long transaction reads the tables", () => {
    /** Runs the migrator while a transaction holds what pg_dump holds, and reads both tables the whole time as the old app does. */
    async function migrateDuring(
      holdMs: number,
      { prepare, hold = "LOCK TABLE two_factor, apikey IN ACCESS SHARE MODE", migrators = 1 }: { prepare?: (db: ReturnType<typeof postgres>) => Promise<unknown>; hold?: string; migrators?: number } = {},
    ) {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      const reader = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      const backup = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        await prepare?.(db);
        const release = Promise.withResolvers<void>();
        const held = backup.begin(async (tx) => {
          await tx.unsafe(hold);
          setTimeout(release.resolve, holdMs);
          await release.promise;
          return Date.now();
        });
        const startedAt = Date.now();
        const migrated = Promise.all(Array.from({ length: migrators }, () => runMigrations())).then(() => Date.now() - startedAt);
        let slowestRead = 0;
        let longestBreak = 0; // between two reads that had to wait
        let stallEndedAt: number | undefined;
        let done = false;
        const reads = (async () => {
          while (!done) {
            const at = Date.now();
            await reader`SELECT (SELECT count(*) FROM two_factor), (SELECT count(*) FROM apikey)`;
            slowestRead = Math.max(slowestRead, Date.now() - at);
            if (Date.now() - at > 1_000) {
              if (stallEndedAt) longestBreak = Math.max(longestBreak, at - stallEndedAt);
              stallEndedAt = Date.now();
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })();
        const took = await migrated.finally(() => { done = true; });
        const releasedAfter = (await held) - startedAt;
        await reads;
        const [column] = await db`SELECT 1 FROM information_schema.columns WHERE table_name = 'two_factor' AND column_name = 'last_totp_step'`;
        return { took, releasedAfter, slowestRead, longestBreak, applied: Boolean(column) };
      } finally {
        await Promise.all([db, reader, backup].map((client) => client.end({ timeout: 5 })));
      }
    }

    it("lets the running app read between attempts, also when several apps start, and finishes once the tables are free", async () => {
      const result = await migrateDuring(16_000, { migrators: 3, prepare: async (db) => {
        const [{ hash }] = await db`SELECT ${createHash("md5").update(readFileSync(path.join(MIGRATIONS_DIR, "0111_two_factor_last_totp_step.sql"), "utf8")).digest("hex")} AS hash`;
        await db`DELETE FROM "__drizzle_migrations" WHERE hash = ${hash}`;
        await db`ALTER TABLE two_factor DROP COLUMN last_totp_step`;
      } });
      expect(result.applied).toBe(true);
      expect(result.slowestRead).toBeLessThan(7_000);
      expect(result.longestBreak).toBeGreaterThan(4_000);
    }, 90_000);

    it("tries again when PostgreSQL stops it to end a deadlock with the running app", async () => {
      const db = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      const app = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      try {
        for (const [file, table, column] of [["0111_two_factor_last_totp_step.sql", "two_factor", "last_totp_step"], ["0120_on_call_ended_notice.sql", "organization", "on_call_ended_notified_at"]]) {
          await db`DELETE FROM "__drizzle_migrations" WHERE hash = ${createHash("md5").update(readFileSync(path.join(MIGRATIONS_DIR, file!), "utf8")).digest("hex")}`;
          await db.unsafe(`ALTER TABLE ${table} DROP COLUMN ${column}`);
        }
        let migrated: Promise<unknown> | undefined;
        // The app read the second table, and reads the first one while the migrator already waits for the second.
        const read = app.begin(async (tx) => {
          await tx`SELECT count(*) FROM organization`;
          migrated = Promise.resolve(runMigrations());
          migrated.catch(() => undefined);
          for (;;) {
            const [waiting] = await db`SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'organization'::regclass`;
            if (waiting) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          return tx`SELECT count(*) FROM two_factor`;
        });
        await expect(read).resolves.toHaveLength(1);
        await migrated;
        const [column] = await db`SELECT 1 FROM information_schema.columns WHERE table_name = 'organization' AND column_name = 'on_call_ended_notified_at'`;
        expect(column).toBeDefined();
      } finally {
        await Promise.all([db, app].map((client) => client.end({ timeout: 5 })));
      }
    }, 90_000);

    it("waits for a row that another transaction holds while plans are seeded", async () => {
      const result = await migrateDuring(9_000, { hold: "SELECT 1 FROM plan_limits FOR UPDATE" });
      expect(result.took).toBeGreaterThan(result.releasedAfter);
    }, 90_000);

    it("does not wait at all when nothing has to change", async () => {
      const result = await migrateDuring(8_000);
      expect(result.took).toBeLessThan(result.releasedAfter);
      expect(result.slowestRead).toBeLessThan(1_000);
    }, 90_000);
  });
});
