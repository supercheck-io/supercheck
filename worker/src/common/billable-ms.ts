/**
 * Billable execution time travels with errors thrown after a container has
 * started, so metering charges only work that actually ran.
 */
const BILLABLE_MS = 'billableMs';
const BILLABLE_VUS = 'billableVirtualUsers';

/** Attach container-run time to an error without changing its class. */
export function attachBillableMs<T>(
  error: T,
  billableMs: number,
  virtualUsers?: number,
): T {
  if (billableMs > 0 && error !== null && typeof error === 'object') {
    try {
      if (Number.isSafeInteger(virtualUsers) && virtualUsers! >= 0) {
        Object.defineProperty(error, BILLABLE_VUS, {
          value: virtualUsers,
          configurable: true,
        });
      }
      Object.defineProperty(error, BILLABLE_MS, {
        value: billableMs,
        enumerable: false,
        configurable: true,
      });
    } catch {
      // Frozen/sealed error objects simply carry no billing evidence.
    }
  }
  return error;
}

/** Container-run time carried by an error; zero when none was attached. */
export function getBillableMs(error: unknown): number {
  if (error !== null && typeof error === 'object') {
    const value = (error as Record<string, unknown>)[BILLABLE_MS];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return 0;
}

/** Native allocation evidence, never a tenant-modifiable summary metric. */
export function getBillableVirtualUsers(error: unknown): number | undefined {
  if (error !== null && typeof error === 'object') {
    const value = (error as Record<string, unknown>)[BILLABLE_VUS];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      return value;
  }
  return undefined;
}

/** Even virtual users that do nothing take 0.1 MB each, and a k6 container has 1.5 GB. */
const MAX_K6_VIRTUAL_USERS = 15_000;

/** Read native k6 progress before bounded console storage truncates it. */
export function createK6AllocationTracker() {
  let pending = '';
  let dropping = false;
  let maximum: number | undefined;
  return {
    write(chunk: string) {
      for (const character of chunk) {
        if (character === '\n' || character === '\r') {
          if (!dropping) {
            const match =
              /^running \([^)]{1,40}\),\s*\d+\/(\d+) VUs(?:,|$)/.exec(pending);
            if (match) {
              const allocated = Number(match[1]);
              if (allocated <= MAX_K6_VIRTUAL_USERS)
                maximum = Math.max(maximum ?? 0, allocated);
            }
          }
          pending = '';
          dropping = false;
        } else if (!dropping) {
          if (pending.length < 1024) pending += character;
          else {
            pending = '';
            dropping = true;
          }
        }
      }
    },
    value: () => maximum,
  };
}

/**
 * True when k6 itself reports that it stopped before the load: the script did not load, its options were refused, or
 * setup() threw. Missing progress lines alone prove nothing, because log lines can be lost. Lines a script prints
 * carry a `source`, so they cannot pass for k6's own.
 */
export function k6StoppedBeforeLoad(output: string): boolean {
  return output.split('\n').some((line) => {
    if (!line.startsWith('{')) return false;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (
        entry.level !== 'error' ||
        entry.source !== undefined ||
        typeof entry.msg !== 'string'
      )
        return false;
      if (
        /^(could not initialize '|There were problems with the specified script configuration)/.test(
          entry.msg,
        )
      )
        return true;
      // The last frame is the function k6 called. It has no name while the script loads, but neither has an unnamed
      // teardown(): k6 prints its scenarios only after the script loaded.
      const frame = entry.msg.trimEnd().split('\n').pop() ?? '';
      return (
        entry.hint === 'script exception' &&
        (/^\s*at setup \(/.test(frame) ||
          (/^\s*at file:\/\//.test(frame) && !/^ *scenarios: \(/m.test(output)))
      );
    } catch {
      return false;
    }
  });
}
