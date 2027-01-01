const { getDatabaseSSLConfig } = require("./db-ssl.js");
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_RETRY_DELAY_MS = 2000;
/**
 * The running app was in the way: a lock timeout, or a deadlock with one of its transactions that PostgreSQL ended by
 * stopping this one. Both pass when everything is rolled back and tried again.
 */
const isLockConflict = (err) => err?.code === "55P03" || err?.code === "40P01";

/** For a catch that turns errors into `false`: a lock conflict must reach the caller that rolls back and tries again. */
function rethrowLockConflict(err) {
  if (isLockConflict(err)) throw err;
}

/**
 * Acquire a transaction-scoped advisory lock.
 *
 * The transaction stays open until releaseMigrationLock commits or rolls back.
 * This is intentional: transaction-scoped locks are released by PostgreSQL on
 * every exit path and remain safe when DATABASE_URL points at a pooler.
 */
async function acquireMigrationLock(
  postgres,
  connectionString,
  {
    lockName = "supercheck-db-migrate-v1",
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    log = () => undefined,
    logSuccess = () => undefined,
    logError = () => undefined,
    onnotice,
  } = {},
) {
  const lockClient = postgres(connectionString, {
    max: 1,
    ssl: getDatabaseSSLConfig(),
    ...(onnotice ? { onnotice } : {}),
  });
  const deadline = Date.now() + timeoutMs;

  log(`Waiting up to ${timeoutMs}ms for the ${lockName} advisory lock...`);

  try {
    while (Date.now() < deadline) {
      // One short transaction per poll: CREATE INDEX CONCURRENTLY on the lock holder waits for the whole
      // transaction of any poll it samples mid-query, so a transaction held across polls deadlocks it.
      await lockClient`BEGIN`;
      // Simple query protocol on purpose: with a bound parameter the idle transaction keeps a snapshot
      // (backend_xmin), and a CREATE INDEX CONCURRENTLY on another connection waits for it, so a pod
      // polling here would deadlock with the pod that holds the lock. Only the lock name is
      // interpolated, with quotes doubled.
      const result = await lockClient.unsafe(
        `SELECT pg_try_advisory_xact_lock(hashtext('${lockName.replace(/'/g, "''")}')) AS acquired`,
      );

      if (result[0]?.acquired === true) {
        logSuccess("Database migration advisory lock acquired");
        return lockClient;
      }

      await lockClient`ROLLBACK`;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }

    logError(
      `Timed out waiting for the database migration advisory lock after ${timeoutMs}ms`,
    );
    // Every failed poll already rolled back; a second ROLLBACK would only log a spurious warning.
    await lockClient.end().catch(() => undefined);
    return null;
  } catch (error) {
    await lockClient`ROLLBACK`.catch(() => undefined);
    await lockClient.end().catch(() => undefined);
    throw error;
  }
}

async function releaseMigrationLock(
  lockClient,
  { commit = false, logSuccess = () => undefined } = {},
) {
  if (!lockClient) return;

  try {
    if (commit) {
      await lockClient`COMMIT`;
      logSuccess("Database migration transaction committed");
    } else {
      await lockClient`ROLLBACK`;
      logSuccess("Database migration transaction rolled back");
    }
  } finally {
    await lockClient.end();
  }
}

async function withMigrationTimeouts(client, migrate) {
  const [previous] = await client`
    SELECT current_setting('lock_timeout') AS lock_timeout,
           current_setting('statement_timeout') AS statement_timeout
  `;
  const result = await migrate();
  // Keep file-local settings out of later migrations and seeds without losing connection defaults.
  await client`
    SELECT set_config('lock_timeout', ${previous.lock_timeout}, true),
           set_config('statement_timeout', ${previous.statement_timeout}, true)
  `;
  return result;
}

module.exports = {
  acquireMigrationLock,
  releaseMigrationLock,
  withMigrationTimeouts,
  isLockConflict,
  rethrowLockConflict,
};
