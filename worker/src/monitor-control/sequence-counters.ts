import { randomUUID } from 'node:crypto';

export type LastResult = {
  isUp: boolean;
  consecutiveFailureCount: number | null;
  consecutiveSuccessCount: number | null;
  alertsSentForFailure: number | null;
  alertsSentForRecovery: number | null;
  details?: object | null;
};

type ResumableMonitor = {
  status: string;
  lastCheckAt: Date | null;
  updatedAt: Date | null;
  frequencyMinutes: number;
};

/**
 * True for a check that began before the monitor was resumed: the monitor waits as `pending` for one made after.
 * There is no resume time column. On a `pending` monitor `updated_at` is the resume (or a later edit), because
 * checks never write it. A monitor without any judged check was only created or edited, not resumed.
 */
export function beganBeforeResume(
  monitor: ResumableMonitor,
  startedAt: Date,
): boolean {
  return (
    monitor.status === 'pending' &&
    monitor.lastCheckAt !== null &&
    monitor.updatedAt !== null &&
    monitor.updatedAt > startedAt
  );
}

/**
 * The status a failed check continues from. An app server of an older version stores `down` on a resume instead of
 * `pending`: written after the last check, with a gap in the checks that only a pause explains. That outage starts
 * anew (`resumed`), or its alerts would count as already sent.
 */
export function statusBeforeFailure(
  monitor: ResumableMonitor,
  checkedAt: Date,
): string {
  const { status, lastCheckAt, updatedAt, frequencyMinutes } = monitor;
  return status === 'down' &&
    lastCheckAt &&
    updatedAt &&
    updatedAt > lastCheckAt &&
    checkedAt.getTime() - lastCheckAt.getTime() >
      2 * 60_000 * Math.max(frequencyMinutes, 1)
    ? 'resumed'
    : status;
}

/**
 * How a failed check of a monitor with one location starts: `last` is the result it continues, if any, and `flag`
 * goes into the details of the new row. The first failure of a `pending` monitor sends no alert, so its recovery
 * must not either (`maintenanceOnly`). But an outage announced before a pause is still open for the people alerted:
 * its recovery is due however few checks fail after the resume (`failureCountUnknown`).
 */
export function failureStart<T extends LastResult>(
  monitor: ResumableMonitor | undefined,
  last: T | undefined,
  checkedAt: Date,
): {
  last: T | undefined;
  flag?: 'maintenanceOnly' | 'failureCountUnknown';
} {
  const status = monitor && statusBeforeFailure(monitor, checkedAt);
  const resumed = status === 'pending' || status === 'resumed';
  const marked =
    (last?.details as { failureCountUnknown?: boolean } | null | undefined)
      ?.failureCountUnknown === true;
  const announced =
    last?.isUp === false &&
    (marked || (resumed && (last.alertsSentForFailure ?? 0) > 0));
  return {
    last: resumed ? undefined : last,
    flag: announced
      ? 'failureCountUnknown'
      : status === 'pending'
        ? 'maintenanceOnly'
        : undefined,
  };
}

/**
 * Per-location failure/recovery sequence counters for a new result row. Mirrors
 * MonitorService.saveMonitorResultToDb so a synthetic missing-region row continues the same
 * sequence a real failed check would have.
 */
export function nextSequenceCounters(
  last: LastResult | undefined,
  isUp: boolean,
  inMaintenance = false,
) {
  if (!isUp && inMaintenance) return frozenFailureCounters(last);
  let consecutiveFailureCount = 0;
  let consecutiveSuccessCount = 0;
  let alertsSentForFailure = 0;
  let alertsSentForRecovery = 0;
  if (!isUp) {
    if (last && !last.isUp) {
      consecutiveFailureCount = (last.consecutiveFailureCount || 0) + 1;
      alertsSentForFailure = last.alertsSentForFailure || 0;
    } else {
      consecutiveFailureCount = 1;
    }
  } else if (last && last.isUp) {
    consecutiveSuccessCount = (last.consecutiveSuccessCount || 0) + 1;
    alertsSentForRecovery = last.alertsSentForRecovery || 0;
  } else {
    consecutiveSuccessCount = 1;
  }
  return {
    consecutiveFailureCount,
    consecutiveSuccessCount,
    alertsSentForFailure,
    alertsSentForRecovery,
    isStatusChange: last ? last.isUp !== isUp : true,
    recoverySequence:
      isUp &&
      (last?.isUp === false ||
        (last?.details as { recoverySequence?: boolean } | null | undefined)
          ?.recoverySequence === true),
  };
}

/**
 * Id of the outage a result row belongs to, kept in its details like the counters: a failing row starts one
 * (or continues the previous failing row's) and an up row keeps the key of the outage it recovers from, so a
 * recovery alert is claimed under the same key as the failure alerts. A legacy failing row without a key gets
 * one here, mid-outage. Used by single-location evaluation; multi-location keeps it in aggregatedAlertState.
 */
export function nextOutageKey(
  last: LastResult | undefined,
  isUp: boolean,
  inMaintenance = false,
): string | undefined {
  const stored = (last?.details as { outageKey?: unknown } | null | undefined)
    ?.outageKey;
  const carried = typeof stored === 'string' ? stored : undefined;
  // A failure inside a window never starts an outage: it keeps one already open before the window, and
  // otherwise has no key, so the first failure after the window opens a fresh one.
  if (!isUp && inMaintenance) return last && !last.isUp ? carried : undefined;
  if (!isUp)
    return last && !last.isUp ? (carried ?? randomUUID()) : randomUUID();
  const recovering =
    last &&
    (!last.isUp ||
      (last.details as { recoverySequence?: boolean } | null | undefined)
        ?.recoverySequence === true);
  return recovering ? carried : undefined;
}

/**
 * A failing check inside a maintenance window does not advance the failure sequence: it keeps the counts of a
 * sequence already open before the window (or zero), so after the window the monitor alerts on its usual
 * threshold however long the window was. Successes are never frozen.
 */
export function frozenFailureCounters(last: LastResult | undefined) {
  const continuing = Boolean(last && !last.isUp);
  return {
    consecutiveFailureCount: continuing
      ? last!.consecutiveFailureCount || 0
      : 0,
    consecutiveSuccessCount: 0,
    alertsSentForFailure: continuing ? last!.alertsSentForFailure || 0 : 0,
    alertsSentForRecovery: 0,
    isStatusChange: last ? last.isUp : true,
    recoverySequence: false,
  };
}
