// SQLSTATE serialization/deadlock/shutdown codes plus postgres.js and Node connection codes; class 08 is checked by prefix.
const TRANSIENT_DB_CODES = new Set([
  '40001',
  '40P01',
  '57P01',
  '57P02',
  '57P03',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
]);

/** Drizzle wraps driver errors, so walk the cause chain for a transient code. */
export function isTransientDbError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (
      typeof code === 'string' &&
      (TRANSIENT_DB_CODES.has(code) || code.startsWith('08'))
    )
      return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Below the 120 s after which recovery takes a run away from a worker that stopped reporting. */
export const DATABASE_RETRY_WINDOW_MS = 60_000;

/** Repeats work that is safe to repeat while the database is briefly away; any other error is thrown at once. */
export async function retryWhileDatabaseIsAway<T>(
  work: () => Promise<T>,
  onRetry?: (error: unknown, attempt: number) => void,
): Promise<T> {
  const deadline = Date.now() + DATABASE_RETRY_WINDOW_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const delay = Math.min(250 * 2 ** (attempt - 1), 5_000);
      if (!isTransientDbError(error) || Date.now() + delay > deadline)
        throw error;
      onRetry?.(error, attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
