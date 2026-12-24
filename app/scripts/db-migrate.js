#!/usr/bin/env node
const { getDatabaseSSLConfig } = require("./db-ssl.js");

/**
 * Simple and Robust Database Migration Script
 * Handles all migration scenarios in a clean, predictable way
 */

const postgres = require("postgres");
const { isIgnorableMigrationStatementError } = require("./migration-errors.js");
const fs = require("fs");
const path = require("path");
const {
  acquireMigrationLock,
  releaseMigrationLock,
  withMigrationTimeouts,
  LOCK_NOT_AVAILABLE,
  rethrowLockTimeout,
} = require("./migration-lock.js");
const { validatePendingConstraints } = require("./validate-constraints.js");
const { encryptLegacyWebhookSecrets } = require("./legacy-webhook-secrets.js");

// Configuration
const MAX_RETRIES = 20;
const RETRY_DELAY = 2000;
const MIGRATION_LOCK_NAME = "supercheck-db-migrate-v1";
const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
// A schema change that waits for a lock makes every later query on that table wait behind it, so a backup or
// another long transaction would stall the app that is still running. Give up quickly, let those queries through
// and try the whole transaction again.
const TABLE_LOCK_TIMEOUT = "5s";
const TABLE_LOCK_RETRY_DELAY_MS = 5_000;

// Environment variables with defaults
const DB_HOST = process.env.DB_HOST || "localhost";
const DB_PORT = process.env.DB_PORT || "5432";
const DB_USER = process.env.DB_USER || "postgres";
const DB_PASSWORD = process.env.DB_PASSWORD || "postgres";
const DB_NAME = process.env.DB_NAME || "supercheck";
const HAS_EXPLICIT_DATABASE_URL =
  typeof process.env.DATABASE_URL === "string" &&
  process.env.DATABASE_URL.trim().length > 0;
// The localhost defaults below are for DB_* fallbacks only; main() refuses to run without an explicit target.
const HAS_EXPLICIT_TARGET = HAS_EXPLICIT_DATABASE_URL || Boolean(process.env.DB_HOST?.trim());
const DATABASE_URL =
  (HAS_EXPLICIT_DATABASE_URL && process.env.DATABASE_URL) ||
  `postgresql://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}`;

function getConnectionTargets(connectionString) {
  if (!HAS_EXPLICIT_DATABASE_URL) {
    return {
      targetConnectionString: connectionString,
      adminConnectionString: `postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/postgres`,
      databaseName: DB_NAME,
    };
  }

  try {
    const targetUrl = new URL(connectionString);
    const adminUrl = new URL(connectionString);
    const databaseName =
      decodeURIComponent(targetUrl.pathname.replace(/^\/+/, "")) || DB_NAME;

    adminUrl.pathname = "/postgres";
    adminUrl.search = targetUrl.search;

    return {
      targetConnectionString: targetUrl.toString(),
      adminConnectionString: adminUrl.toString(),
      databaseName,
    };
  } catch {
    return {
      targetConnectionString: connectionString,
      adminConnectionString: `postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/postgres`,
      databaseName: DB_NAME,
    };
  }
}

function parseBooleanEnv(value) {
  if (typeof value !== "string") return undefined;

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function parsePositiveIntegerEnv(value, fallback) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const MIGRATION_LOCK_TIMEOUT_MS = parsePositiveIntegerEnv(
  process.env.DB_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS
);

const DEFERRED_STATEMENT_TIMEOUT_MS = parsePositiveIntegerEnv(
  process.env.DB_DEFERRED_MIGRATION_TIMEOUT_MS,
  30 * 60 * 1000
);

const {
  targetConnectionString: TARGET_DATABASE_URL,
  adminConnectionString: ADMIN_DATABASE_URL,
  databaseName: TARGET_DB_NAME,
} = getConnectionTargets(DATABASE_URL);
const IS_SELF_HOSTED = parseBooleanEnv(process.env.SELF_HOSTED) === true;
const EXPLICIT_SKIP_ADMIN_OPERATIONS = parseBooleanEnv(
  process.env.DB_SKIP_ADMIN_OPERATIONS
);

// If deployment is cloud-hosted (SELF_HOSTED is not true), treat DB as managed.
const IS_CLOUD_DB =
  EXPLICIT_SKIP_ADMIN_OPERATIONS !== undefined
    ? EXPLICIT_SKIP_ADMIN_OPERATIONS
    : !IS_SELF_HOSTED;
const CLOUD_MODE_SOURCE =
  EXPLICIT_SKIP_ADMIN_OPERATIONS !== undefined
    ? "DB_SKIP_ADMIN_OPERATIONS override"
    : IS_SELF_HOSTED
      ? "SELF_HOSTED=true"
      : "SELF_HOSTED is not true (cloud mode)";

// Logging functions
function log(message) {
  console.log(`[${new Date().toISOString()}] [MIGRATION] ${message}`);
}

function logSuccess(message) {
  console.log(`[${new Date().toISOString()}] [SUCCESS] ${message}`);
}

function logError(message) {
  console.error(`[${new Date().toISOString()}] [ERROR] ${message}`);
}

function logWarning(message) {
  console.log(`[${new Date().toISOString()}] [WARNING] ${message}`);
}

// RAISE WARNING from a migration (e.g. an index skipped because duplicate rows exist) is repeated in the
// final summary. Every other notice (identifier truncation, RAISE NOTICE) stays quiet.
const migrationWarnings = [];
function onNotice(notice) {
  if (notice?.severity !== "WARNING") return;
  migrationWarnings.push(notice.message);
  logWarning(notice.message);
}


function isMissingDatabaseError(error) {
  if (!error) return false;

  const errorCode = String(error.code || "").toUpperCase();
  if (errorCode === "3D000") return true;

  const message = String(error.message || "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("unknown database") ||
    message.includes("invalid catalog name")
  );
}

// Function to wait for database to be ready
async function waitForConnection(connectionString, connectionLabel, options = {}) {
  const {
    maxRetries = MAX_RETRIES,
    retryDelayMs = RETRY_DELAY,
    stopOnMissingDatabase = false,
  } = options;

  log(`Waiting for ${connectionLabel} to be ready...`);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    log(`Attempt ${attempt}/${maxRetries}: Checking ${connectionLabel}...`);

    let client;

    try {
      client = postgres(connectionString, { ssl: getDatabaseSSLConfig() });
      await client`SELECT 1`;
      logSuccess(`${connectionLabel} is ready`);
      return true;
    } catch (err) {
      log(`${connectionLabel} not ready: ${err.message}`);

      if (stopOnMissingDatabase && isMissingDatabaseError(err)) {
        logWarning(
          `${connectionLabel} appears to be missing. Skipping further retries.`
        );
        return false;
      }

      if (attempt < maxRetries) {
        log(`Waiting ${retryDelayMs}ms before next attempt...`);
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    } finally {
      if (client) {
        try {
          await client.end();
        } catch {
          // Best-effort cleanup for failed connection attempts.
        }
      }
    }
  }

  logError(`${connectionLabel} failed to become ready after maximum attempts`);
  return false;
}

async function waitForDatabase() {
  return waitForConnection(ADMIN_DATABASE_URL, "database");
}

// Function to create database if it doesn't exist
async function createDatabaseIfNotExists() {
  log(`Checking if database '${TARGET_DB_NAME}' exists...`);

  try {
    // Try to connect to the target database
    const targetClient = postgres(TARGET_DATABASE_URL, { ssl: getDatabaseSSLConfig() });
    await targetClient`SELECT 1`;
    await targetClient.end();
    logSuccess(`Database '${TARGET_DB_NAME}' exists and is accessible`);
    return true;
  } catch (err) {
    if (isMissingDatabaseError(err)) {
      log(`Database '${TARGET_DB_NAME}' does not exist, creating it...`);

      try {
        const adminClient = postgres(ADMIN_DATABASE_URL, { ssl: getDatabaseSSLConfig() });
        const quotedName = `"${TARGET_DB_NAME.replace(/"/g, '""')}"`;  
        await adminClient.unsafe(`CREATE DATABASE ${quotedName}`);
        await adminClient.end();
        logSuccess(`Database '${TARGET_DB_NAME}' created successfully`);
        return true;
      } catch (createErr) {
        logError(
          `Failed to create database '${TARGET_DB_NAME}': ${createErr.message}`
        );
        return false;
      }
    } else {
      logError(`Database connection error: ${String(err.message || err)}`);
      return false;
    }
  }
}

// A file whose first comment line is `-- supercheck:no-transaction` cannot run inside the migration
// transaction (CREATE INDEX CONCURRENTLY is refused there). Such files run after that transaction commits.
// Rule: every CREATE INDEX CONCURRENTLY in such a file must use IF NOT EXISTS (a retry re-runs the whole
// file); the runner rejects a violating file at load time, before any migration runs.
const NO_TRANSACTION_MARKER = /^--\s*supercheck:no-transaction\s*$/m;
const deferredMigrations = [];

function hasNoTransactionMarker(sql) {
  // Only the leading comment block counts: a marker after SQL must not defer the file.
  const lines = sql.split(/\r?\n/);
  const end = lines.findIndex((l) => l.trim() !== "" && !l.trimStart().startsWith("--"));
  return NO_TRANSACTION_MARKER.test((end === -1 ? lines : lines.slice(0, end)).join("\n"));
}

const CONCURRENT_INDEX =
  /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?(?:\s+ON\s+(?:ONLY\s+)?((?:"?[A-Za-z0-9_]+"?\.)?"?[A-Za-z0-9_]+"?))?/gi;

function concurrentIndexes(sql) {
  // Blank string literals first, so a `--` or `/*` inside one is not read as a comment; then drop comments.
  const code = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, "");
  return [...code.matchAll(CONCURRENT_INDEX)].map((m) => ({
    name: m[2],
    table: m[3],
    ifNotExists: Boolean(m[1]),
  }));
}

function concurrentIndexNames(sql) {
  return concurrentIndexes(sql).map((i) => i.name);
}

// A deferred file re-runs every statement on each attempt, until the whole file succeeds and is recorded.
// A plain CREATE INDEX CONCURRENTLY would then fail with "already exists" on the retry and block the
// statements after it. So every CONCURRENTLY build in a no-transaction file must use IF NOT EXISTS.
function assertDeferredFileRerunnable(file, sql) {
  const plain = concurrentIndexes(sql).filter((i) => !i.ifNotExists);
  if (plain.length > 0) {
    throw new Error(
      `${file}: no-transaction migrations must use CREATE INDEX CONCURRENTLY IF NOT EXISTS so a retry is safe (missing on: ${plain
        .map((i) => i.name)
        .join(", ")})`
    );
  }
}

// A failed or interrupted CONCURRENTLY build leaves an INVALID index; IF NOT EXISTS would then skip it
// forever. Drop it so the retry rebuilds it. The index lives in its table's schema, so match on the table
// the statement names (resolved like CREATE INDEX resolves it) and drop from that schema.
async function dropInvalidIndexes(client, sql) {
  for (const { name, table } of concurrentIndexes(sql)) {
    if (!table) continue;
    const invalid = await client`
      SELECT n.nspname AS schema
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.relname = ${name} AND c.relnamespace = t.relnamespace
        AND t.oid = to_regclass(${table}) AND NOT i.indisvalid
    `;
    for (const { schema } of invalid) {
      logWarning(`Dropping invalid index ${name} left by an earlier failed build`);
      await client.unsafe(
        `DROP INDEX CONCURRENTLY IF EXISTS "${schema.replace(/"/g, '""')}"."${name.replace(/"/g, '""')}"`
      );
    }
  }
}

// Through a transaction-mode pooler (PgBouncer, PlanetScale) a session SET and the next statement can hit
// different backends, and the SET can leak to a backend other clients use, so it is skipped there.
function looksPooled(url) {
  try {
    const u = new URL(String(url).replace(/^postgres(ql)?:/i, "http:"));
    // Hostname, the `host` parameter and the conventional `pgbouncer=true` flag only: other parameters
    // (application_name=...) say nothing about the server.
    return (
      u.port === "6432" ||
      u.searchParams.get("pgbouncer") === "true" ||
      /pgbouncer|pooler/i.test(`${u.hostname} ${u.searchParams.get("host") ?? ""}`)
    );
  } catch {
    return false;
  }
}

async function setStatementTimeout(client, ms) {
  await client.unsafe(`SET statement_timeout = ${Number(ms)}`);
}

// Runs the deferred no-transaction files after the main migration transaction has committed.
// Locking matches the main runner (pooler-safe): a dedicated connection holds BEGIN +
// pg_try_advisory_xact_lock on the same key for the whole step, and the CONCURRENTLY build runs on a
// second connection in autocommit. A file is recorded only after every statement succeeded.
// These files are performance work (indexes): a failed build is logged as a warning, left unrecorded so
// the next deploy retries it, and never fails the run or blocks startup.
async function runDeferredMigrations(items = deferredMigrations) {
  if (items.length === 0) return true;
  let lockClient;
  let client;
  const useStatementTimeout = !looksPooled(TARGET_DATABASE_URL);
  try {
    lockClient = await acquireMigrationLock(postgres, TARGET_DATABASE_URL, {
      lockName: MIGRATION_LOCK_NAME,
      timeoutMs: MIGRATION_LOCK_TIMEOUT_MS,
      log,
      logSuccess,
      logError: logWarning,
    });
    if (!lockClient) {
      logWarning("Skipping no-transaction migrations (lock unavailable); the next deploy retries them");
      return true;
    }
    // A build that outlives the timeout fails like any other deferred failure: unrecorded, retried next deploy.
    if (!useStatementTimeout) {
      log("DATABASE_URL is a connection pooler: deferred index builds run without a statement timeout");
    }
    // prepare: false keeps queries working through a transaction-mode pooler without prepared statements.
    client = postgres(TARGET_DATABASE_URL, {
      max: 1,
      prepare: false,
      ssl: getDatabaseSSLConfig(),
      onnotice: () => {},
    });
    for (const { file, content, hash } of items) {
      try {
        const [applied] = await client`SELECT id FROM "__drizzle_migrations" WHERE hash = ${hash}`;
        if (applied) continue;

        log(`Applying migration outside a transaction: ${file}`);
        // One reserved connection holds the session SET and every statement, so they cannot land on
        // different connections (a CREATE INDEX CONCURRENTLY cannot run in a transaction to pin them).
        const reserved = await client.reserve();
        try {
          // A session SET, not a startup parameter: poolers reject unsupported startup parameters.
          if (useStatementTimeout) await setStatementTimeout(reserved, DEFERRED_STATEMENT_TIMEOUT_MS);
          await dropInvalidIndexes(reserved, content);
          // No IF NOT EXISTS rewriting and no savepoints: the file is exactly what the author wrote.
          for (const statement of content.split("--> statement-breakpoint")) {
            if (statement.replace(/--[^\n]*/g, "").trim().length === 0) continue;
            await reserved.unsafe(statement.trim());
          }
        } finally {
          reserved.release();
        }
        await client`
          INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (${hash}, ${Date.now()})
        `;
        logSuccess(`Migration ${file} applied successfully`);
      } catch (err) {
        logWarning(`Deferred migration ${file} (index ${concurrentIndexNames(content).join(", ")}) failed and will be retried on the next deploy: ${err.message}`);
        // A statement timeout or dropped connection can leave the pooled connection unusable.
        await client.end({ timeout: 5 }).catch(() => undefined);
        client = postgres(TARGET_DATABASE_URL, { max: 1, prepare: false, ssl: getDatabaseSSLConfig(), onnotice: () => {} });
      }
    }
  } catch (err) {
    logWarning(`Deferred migrations skipped: ${err.message}`);
  } finally {
    await client?.end({ timeout: 5 }).catch(() => undefined);
    await releaseMigrationLock(lockClient, { commit: false, logSuccess: () => undefined }).catch(() => undefined);
  }
  return true;
}

const WEBHOOK_SECRET_DROP_MIGRATION = "0056_";

// 0053 refuses a non-UTC database that already holds data; its own message does not say how to proceed.
function migrationFailureHint(err) {
  if (!/0053_timestamptz stopped/.test(String(err?.message))) return null;
  return (
    `Hint: if you have confirmed the stored timestamps are UTC, set the database TimeZone to UTC ` +
    `(ALTER DATABASE "${TARGET_DB_NAME.replace(/"/g, '""')}" SET timezone TO 'UTC';), reconnect, and run the migration again.`
  );
}

// Function to run migrations
async function runMigrations(client) {
  log("Running database migrations...");

  try {
    // Get the migrations directory
    const migrationsDir = path.join(process.cwd(), "src", "db", "migrations");

    if (!fs.existsSync(migrationsDir)) {
      logError(`Migrations directory not found: ${migrationsDir}`);
      logError("Current directory structure:");
      logError(`  Current dir: ${process.cwd()}`);
      logError(`  Available: ${fs.readdirSync(process.cwd()).join(", ")}`);
      if (fs.existsSync("src")) {
        logError(`  src contents: ${fs.readdirSync("src").join(", ")}`);
      }
      if (fs.existsSync("src/db")) {
        logError(`  src/db contents: ${fs.readdirSync("src/db").join(", ")}`);
      }
      return false;
    }

    // Read migration files
    const migrationFiles = fs
      .readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql"))
      .sort();

    log(`Found ${migrationFiles.length} migration files`);

    if (migrationFiles.length === 0) {
      logWarning("No migration files found");
      return true;
    }

    // Fail fast, before anything runs, on a deferred file that is not safe to re-run.
    for (const file of migrationFiles) {
      const content = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      if (!hasNoTransactionMarker(content)) continue;
      try {
        assertDeferredFileRerunnable(file, content);
      } catch (err) {
        logError(err.message);
        return false;
      }
    }

    // Check if migrations table exists
    const migrationsTableExists = await client`
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_schema = 'public' 
                AND table_name = '__drizzle_migrations'
            );
        `.then((result) => result[0]?.exists);

    if (!migrationsTableExists) {
      log("Creating migrations table...");
      await client`
                CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
                    "id" SERIAL PRIMARY KEY,
                    "hash" text NOT NULL,
                    "created_at" bigint
                );
            `;
    }

    // Run each migration
    for (const migrationFile of migrationFiles) {
      const migrationPath = path.join(migrationsDir, migrationFile);
      let migrationContent = fs.readFileSync(migrationPath, "utf8");
      const migrationHash = require("crypto")
        .createHash("md5")
        .update(migrationContent)
        .digest("hex");

      // Check if migration has already been applied
      const applied = await client`
                SELECT id FROM "__drizzle_migrations" WHERE hash = ${migrationHash}
            `.then((result) => result.length > 0);

      if (applied) {
        log(`Migration ${migrationFile} already applied, skipping`);
        continue;
      }

      if (hasNoTransactionMarker(migrationContent)) {
        log(`Migration ${migrationFile} runs after the migration transaction commits`);
        deferredMigrations.push({ file: migrationFile, content: migrationContent, hash: migrationHash });
        continue;
      }

      log(`Applying migration: ${migrationFile}`);

      try {
        // 0056 drops the plaintext webhook secrets; they must be encrypted first (same transaction, sees 0047's column).
        if (migrationFile.startsWith(WEBHOOK_SECRET_DROP_MIGRATION)) {
          await encryptLegacyWebhookSecrets(client, log);
        }

        // Make migration idempotent by adding IF NOT EXISTS to CREATE statements
        migrationContent = migrationContent.replace(
          /CREATE TABLE "([^"]+)"/g,
          'CREATE TABLE IF NOT EXISTS "$1"'
        );
        migrationContent = migrationContent.replace(
          /CREATE INDEX "([^"]+)"/g,
          'CREATE INDEX IF NOT EXISTS "$1"'
        );
        migrationContent = migrationContent.replace(
          /CREATE UNIQUE INDEX "([^"]+)"/g,
          'CREATE UNIQUE INDEX IF NOT EXISTS "$1"'
        );

        // Split migration into individual statements
        const statements = migrationContent
          .split("--> statement-breakpoint")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);

        // Execute each statement individually with error handling
        await withMigrationTimeouts(client, async () => {
          for (const statement of statements) {
            if (!statement) continue;

            await client`SAVEPOINT migration_statement`;
            try {
              await client.unsafe(statement);
              await client`RELEASE SAVEPOINT migration_statement`;
            } catch (stmtErr) {
              await client`ROLLBACK TO SAVEPOINT migration_statement`;
              await client`RELEASE SAVEPOINT migration_statement`;

              // Log but don't fail on certain expected errors
              const errorMsg = stmtErr.message.toLowerCase();
              if (isIgnorableMigrationStatementError(statement, errorMsg, stmtErr.code)) {
                log(`Skipping statement (idempotent): ${stmtErr.message}`);
              } else {
                // Re-throw unexpected errors
                throw stmtErr;
              }
            }
          }
        });

        // Record the migration
        await client`
                    INSERT INTO "__drizzle_migrations" (hash, created_at)
                    VALUES (${migrationHash}, ${Date.now()})
                `;

        logSuccess(`Migration ${migrationFile} applied successfully`);
      } catch (err) {
        rethrowLockTimeout(err);
        logError(`Failed to apply migration ${migrationFile}: ${err.message}`);
        const hint = migrationFailureHint(err);
        if (hint) logError(hint);
        return false;
      }
    }

    logSuccess("All migrations completed successfully");
    return true;
  } catch (err) {
    rethrowLockTimeout(err);
    logError(`Migration error: ${err.message}`);
    return false;
  }
}

// Function to ensure critical columns exist for Polar billing
// Since app is not live yet, we can be more aggressive about schema fixes
async function ensurePolarColumns(client) {
  log("Ensuring Polar billing columns exist...");

  try {
    // Check if organization table exists
    const orgTableExists = await client`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = 'organization'
      );
    `.then((result) => result[0]?.exists);

    if (!orgTableExists) {
      log("Organization table doesn't exist, will be created by migration");
      return true;
    }

    // Define all required Polar columns
    const requiredColumns = [
      { name: "polar_customer_id", type: "text" },
      { name: "subscription_plan", type: "text" },
      { name: "subscription_status", type: "text DEFAULT 'none'" },
      { name: "subscription_id", type: "text" },
      { name: "subscription_started_at", type: "timestamptz" },
      { name: "subscription_ends_at", type: "timestamptz" },
      { name: "playwright_minutes_used", type: "integer DEFAULT 0" },
      { name: "k6_vu_minutes_used", type: "integer DEFAULT 0" },
      { name: "usage_period_start", type: "timestamptz" },
      { name: "usage_period_end", type: "timestamptz" },
    ];

    for (const column of requiredColumns) {
      const columnExists = await client`
        SELECT EXISTS (
          SELECT FROM information_schema.columns 
          WHERE table_schema = 'public' 
          AND table_name = 'organization'
          AND column_name = ${column.name}
        );
      `.then((result) => result[0]?.exists);

      if (!columnExists) {
        log(`Adding missing ${column.name} column to organization table`);

        try {
          await client.unsafe(
            `ALTER TABLE organization ADD COLUMN IF NOT EXISTS ${column.name} ${column.type}`
          );
          logSuccess(`Added ${column.name} column`);
        } catch (err) {
          rethrowLockTimeout(err);
          logError(`Failed to add ${column.name}: ${err.message}`);
          return false;
        }
      } else {
        log(`${column.name} column already exists`);
      }
    }

    logSuccess("All Polar billing columns verified");
    return true;
  } catch (err) {
    rethrowLockTimeout(err);
    logError(`Polar column check error: ${err.message}`);
    return false;
  }
}

async function ensureBetterAuthApiKeyColumns(client) {
  log("Ensuring Better Auth API key columns exist...");

  try {
    const apiKeyTableExists = await client`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'apikey'
      );
    `.then((result) => result[0]?.exists);

    if (!apiKeyTableExists) {
      log("apikey table does not exist yet, skipping Better Auth API key checks");
      return true;
    }

    const [configId] = await client`
      SELECT column_default, is_nullable, to_regclass('public.apikey_config_id_idx') IS NOT NULL AS indexed
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'apikey'
        AND column_name = 'config_id'
    `;

    // This runs on every start. The statements below lock the table even when they change nothing.
    if (configId?.indexed && configId.is_nullable === "NO" && configId.column_default?.startsWith("'default'")) {
      logSuccess("Better Auth API key columns verified");
      return true;
    }

    if (!configId) {
      log("Adding missing config_id column to apikey table");
      await client`
        ALTER TABLE "apikey"
        ADD COLUMN IF NOT EXISTS "config_id" text
      `;
    } else {
      log("config_id column already exists on apikey table");
    }

    await client`
      UPDATE "apikey"
      SET "config_id" = 'default'
      WHERE "config_id" IS NULL
    `;

    await client`
      ALTER TABLE "apikey"
      ALTER COLUMN "config_id" SET DEFAULT 'default'
    `;

    await client`
      ALTER TABLE "apikey"
      ALTER COLUMN "config_id" SET NOT NULL
    `;

    await client`
      CREATE INDEX IF NOT EXISTS "apikey_config_id_idx"
      ON "apikey" USING btree ("config_id")
    `;

    logSuccess("Better Auth API key columns verified");
    return true;
  } catch (err) {
    rethrowLockTimeout(err);
    logError(`Better Auth API key column check error: ${err.message}`);
    return false;
  }
}

// Function to verify migrations
async function verifyMigrations(client) {
  log("Verifying migrations...");

  try {
    // Check if key tables exist
    const tables = ["user", "organization", "tests", "jobs", "runs", "apikey"];
    const missingTables = [];

    for (const table of tables) {
      const exists = await client`
                SELECT EXISTS (
                    SELECT FROM information_schema.tables 
                    WHERE table_schema = 'public' 
                    AND table_name = ${table}
                );
            `.then((result) => result[0]?.exists);

      if (!exists) {
        missingTables.push(table);
      }
    }

    if (missingTables.length > 0) {
      logError(`Missing tables: ${missingTables.join(", ")}`);
      return false;
    }

    logSuccess("Migration verification passed");
    return true;
  } catch (err) {
    logError(`Verification error: ${err.message}`);
    return false;
  }
}

// Function to run database seeds (idempotent)
async function runSeeds(client) {
  log("Running database seeds...");

  try {
    const seedModule = require("./db-seed.js");
    // Run plan_limits seeding
    if (!(await seedModule.seedPlanLimits(client))) {
      logError("Failed to seed plan_limits");
      return false;
    }

    // Run overage_pricing seeding
    if (!(await seedModule.seedOveragePricing(client))) {
      logError("Failed to seed overage_pricing");
      return false;
    }

    logSuccess("Database seeds completed successfully");
    return true;
  } catch (err) {
    rethrowLockTimeout(err);
    logError(`Seeding error: ${err.message}`);
    return false;
  }
}

// Function to verify plan_limits are seeded (CRITICAL)
async function verifyPlanLimitsSeeded(client) {
  log("Verifying plan_limits table has required data...");

  try {
    // Check if plan_limits table exists
    const tableExists = await client`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = 'plan_limits'
      );
    `.then((result) => result[0]?.exists);

    if (!tableExists) {
      logError("plan_limits table does not exist");
      return false;
    }

    // Check if required plans exist
    const plans = await client`SELECT plan FROM plan_limits ORDER BY plan`;
    const planNames = plans.map((p) => p.plan);

    if (planNames.length === 0) {
      logError("plan_limits table is empty - no plans found");
      return false;
    }

    // Verify all required plans exist
    const requiredPlans = ["plus", "pro", "unlimited"];
    const missingPlans = requiredPlans.filter((p) => !planNames.includes(p));

    if (missingPlans.length > 0) {
      logError(`Missing required plans: ${missingPlans.join(", ")}`);
      return false;
    }

    logSuccess(
      `Verified ${planNames.length} plan(s) in database: ${planNames.join(", ")}`
    );
    return true;
  } catch (err) {
    logError(`Plan limits verification error: ${err.message}`);
    return false;
  }
}

// The critical schema/seed sequence, serialized across all app Pods by the advisory lock that `client` holds.
// Do not move individual calls out of this lock without proving they are read-only and safe during a
// concurrent rollout. Throws on a table lock timeout, so the caller can roll back and try again.
async function applySchemaAndSeeds(client) {
  // An operator's own limit on the connection wins.
  await client`
    SELECT set_config('lock_timeout', ${TABLE_LOCK_TIMEOUT}, true) WHERE current_setting('lock_timeout') = '0'
  `;

  if (!(await runMigrations(client))) return false;

  // Ensure Better Auth v1.6 api-key schema drift is repaired
  if (!(await ensureBetterAuthApiKeyColumns(client))) {
    logError("Failed to ensure Better Auth API key columns exist");
    return false;
  }

  if (!(await verifyMigrations(client))) return false;

  // Ensure Polar columns exist (critical for subscription flow)
  if (!(await ensurePolarColumns(client))) {
    logError("Failed to ensure Polar columns exist");
    return false;
  }

  // Seeds are idempotent - safe to run multiple times
  if (!(await runSeeds(client))) {
    logError("CRITICAL: Database seeding failed.");
    return false;
  }

  // Verify plan_limits are seeded (CRITICAL - app cannot function without this)
  if (!(await verifyPlanLimitsSeeded(client))) {
    logError("CRITICAL: plan_limits table is empty after seeding.");
    return false;
  }
  return true;
}

// Main function
async function main() {
  if (!HAS_EXPLICIT_TARGET) {
    logError(
      "Refusing to run: neither DATABASE_URL nor DB_HOST is set, so the migrator would target " +
        "postgres:postgres@localhost:5432. Set DATABASE_URL (npm scripts do not load .env: " +
        "`set -a; . ./.env; set +a` first, or pass DATABASE_URL=... explicitly)."
    );
    process.exit(1);
  }
  let migrationLockClient;
  let migrationCompleted = false;

  try {
    log("Starting database migration process...");
    log(`Database URL: ${DATABASE_URL.replace(/:[^:@]*@/, ":***@")}`);
    log(`Cloud database mode: ${IS_CLOUD_DB} (${CLOUD_MODE_SOURCE})`);
    log(`Target database: ${TARGET_DB_NAME}`);

    let shouldSkipAdminOperations = IS_CLOUD_DB;
    let targetConnectionVerified = false;

    // In auto mode with DATABASE_URL, verify target connectivity first.
    // If target DB is already reachable, admin operations are unnecessary.
    if (
      !shouldSkipAdminOperations &&
      EXPLICIT_SKIP_ADMIN_OPERATIONS === undefined &&
      HAS_EXPLICIT_DATABASE_URL
    ) {
      log(
        "Auto mode with DATABASE_URL detected. Probing target database before admin operations..."
      );
      if (
        await waitForConnection(TARGET_DATABASE_URL, "target database connection", {
          maxRetries: 3,
          stopOnMissingDatabase: true,
        })
      ) {
        shouldSkipAdminOperations = true;
        targetConnectionVerified = true;
        logSuccess(
          "Target database is reachable. Skipping admin DB wait/create steps."
        );
      }
    }

    if (shouldSkipAdminOperations) {
      if (!targetConnectionVerified) {
        // In cloud mode, DB is assumed managed/provisioned.
        // Skip admin DB wait/create and only verify connectivity.
        log("Cloud database detected. Verifying connection with retries...");
        if (
          !(await waitForConnection(
            TARGET_DATABASE_URL,
            "cloud database connection"
          ))
        ) {
          process.exit(1);
        }
      }
    } else {
      // Self-hosted/admin-access path: wait for admin database and create target if needed
      // Step 1: Wait for database to be ready
      if (!(await waitForDatabase())) {
        process.exit(1);
      }

      // Step 2: Create database if it doesn't exist
      if (!(await createDatabaseIfNotExists())) {
        process.exit(1);
      }
    }

    const deadline = Date.now() + MIGRATION_LOCK_TIMEOUT_MS;
    let retrying = false;
    while (!migrationCompleted) {
      deferredMigrations.length = 0;
      migrationWarnings.length = 0;
      migrationLockClient = await acquireMigrationLock(
        postgres,
        TARGET_DATABASE_URL,
        {
          lockName: MIGRATION_LOCK_NAME,
          timeoutMs: MIGRATION_LOCK_TIMEOUT_MS,
          log,
          logSuccess,
          logError,
          onnotice: onNotice,
        },
      );
      if (!migrationLockClient) {
        process.exitCode = 1;
        return;
      }

      try {
        // Pause while holding the advisory lock: other starting apps would otherwise take turns blocking the table.
        if (retrying) await new Promise((resolve) => setTimeout(resolve, TABLE_LOCK_RETRY_DELAY_MS));
        if (!(await applySchemaAndSeeds(migrationLockClient))) {
          process.exitCode = 1;
          return;
        }
        migrationCompleted = true;
      } catch (err) {
        if (err?.code !== LOCK_NOT_AVAILABLE) throw err;
        if (Date.now() + TABLE_LOCK_RETRY_DELAY_MS > deadline) {
          logError("A table stayed in use by another transaction, for example a backup. Nothing was changed; start the app again when it has finished.");
          throw err;
        }
        logWarning(`A table is in use by another transaction, for example a backup. Nothing was changed; trying again in ${TABLE_LOCK_RETRY_DELAY_MS / 1000} seconds.`);
        await releaseMigrationLock(migrationLockClient, { logSuccess });
        migrationLockClient = undefined;
        retrying = true;
      }
    }

    logSuccess("Database migration process completed successfully");
  } catch (err) {
    logError(`Unexpected error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await releaseMigrationLock(migrationLockClient, {
      commit: migrationCompleted,
      logSuccess,
    });
    if (migrationCompleted) {
      await validateAfterCommit();
      await runDeferredMigrations();
    }
  }
}

// Constraints added NOT VALID are validated once the migration transaction has committed, each in its
// own short transaction that blocks neither reads nor writes. Never fails the deploy.
async function validateAfterCommit() {
  let client;
  try {
    client = postgres(TARGET_DATABASE_URL, { max: 1, ssl: getDatabaseSSLConfig() });
    await validatePendingConstraints(client, { log, logWarning });
    await reportNotValidViolations(client);
    if (migrationWarnings.length) {
      logWarning(`Migration warnings (${migrationWarnings.length}): ${migrationWarnings.join(" | ")}`);
    }
  } catch (err) {
    logWarning(`Skipped constraint validation: ${err.message}`);
  } finally {
    await client?.end({ timeout: 5 }).catch(() => undefined);
  }
}

// A CHECK left NOT VALID is enforced on every new write AND on any UPDATE of an existing row, so a legacy row
// that violates it cannot be edited until fixed. Count them per constraint so operators can clean them up.
async function reportNotValidViolations(client) {
  const checks = await client`
    SELECT conrelid::regclass::text AS table_name, conname, pg_get_expr(conbin, conrelid) AS expr
    FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace AND NOT convalidated AND contype = 'c'
    ORDER BY 1, 2`;
  for (const { table_name: table, conname: name, expr } of checks) {
    try {
      // Bounded: start.sh waits for this script, so a slow count must time out and warn, not delay startup.
      const [{ n }] = await client.begin(async (tx) => {
        await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10min', true)`;
        return tx.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE NOT (${expr})`);
      });
      logWarning(
        `Constraint ${name} on ${table} is NOT VALID: ${n} existing row(s) violate it and cannot be updated until corrected (SELECT * FROM ${table} WHERE NOT (${expr}))`
      );
    } catch (err) {
      logWarning(`Could not count violations of ${name}: ${err.message}`);
    }
  }
}

module.exports = { migrationFailureHint, onNotice, migrationWarnings, reportNotValidViolations, looksPooled, setStatementTimeout, hasNoTransactionMarker, concurrentIndexNames, concurrentIndexes, assertDeferredFileRerunnable };

// Run the main function
if (require.main === module) main();
