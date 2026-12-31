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

type AlertThresholds =
  { failureThreshold?: number; recoveryThreshold?: number } | null | undefined;

export type RecoveringMonitor = {
  alertConfig?: AlertThresholds;
  frequencyMinutes?: number | null;
};

/** A recovery held back by maintenance stays due this long after the last held check (time, not check count). */
const RECOVERY_HOLD_RETRY_MS = 60 * 60 * 1000;

type RecoveryHold = { recoveryHeldAt?: string; recoveryHeldKey?: string };

/** The counters of passing checks after an outage, from the aggregated state or a result row. */
type RecoveryState = {
  consecutiveSuccessCount?: number | null;
  alertsSentForRecovery?: number | null;
  recoverySequence?: boolean;
  priorFailureCount?: number;
  maintenanceOnly?: boolean;
  outageKey?: string;
} & RecoveryHold;

/** False after a blip shorter than the failure threshold or only seen in maintenance: no outage, no recovery alert. */
export function endsOutage(
  { priorFailureCount = 0, maintenanceOnly }: RecoveryState,
  alertConfig: AlertThresholds,
): boolean {
  return (
    maintenanceOnly !== true &&
    !(
      priorFailureCount > 0 &&
      priorFailureCount < (alertConfig?.failureThreshold || 1)
    )
  );
}

/** An undeliverable recovery is not retried forever: false once this many checks have passed. */
export function recoveryStillDue(
  consecutiveSuccessCount: number,
  alertConfig: AlertThresholds,
): boolean {
  const threshold = alertConfig?.recoveryThreshold || 1;
  return consecutiveSuccessCount < threshold + Math.max(5, threshold * 2);
}

/** Whether maintenance held back the recovery of this outage recently. */
export function recoveryHeldRecently(
  { recoveryHeldAt, recoveryHeldKey }: RecoveryHold,
  outageKey: string | undefined,
  frequencyMinutes: number | null | undefined,
): boolean {
  // The hold outlasts one check interval, so a monitor that checks hourly or daily still sees it after a window.
  const holdMs = Math.max(
    RECOVERY_HOLD_RETRY_MS,
    2 * 60_000 * (Number(frequencyMinutes) || 0),
  );
  // An absent or odd time is NaN, which is never recent.
  return (
    Boolean(outageKey) &&
    recoveryHeldKey === outageKey &&
    Date.now() - Date.parse(recoveryHeldAt ?? '') < holdMs
  );
}

/** A failure now interrupts a recovery that people still wait for. */
export function owesRecovery(
  state: RecoveryState,
  monitor: RecoveringMonitor | undefined,
): boolean {
  return (
    state.recoverySequence === true &&
    !state.alertsSentForRecovery &&
    state.maintenanceOnly !== true &&
    // A count is kept only when no failure alert went out, for example while alerts were off: nobody waits then.
    state.priorFailureCount === undefined &&
    (recoveryStillDue(
      state.consecutiveSuccessCount ?? 0,
      monitor?.alertConfig,
    ) ||
      recoveryHeldRecently(state, state.outageKey, monitor?.frequencyMinutes))
  );
}

/**
 * How a failed check of a monitor with one location starts: `last` is the result it continues, if any, and `flag`
 * goes into the details of the new row. The first failure of a `pending` monitor sends no alert, so its recovery
 * must not either (`maintenanceOnly`). But an outage announced before a pause is still open for the people alerted:
 * its recovery is due however few checks fail after the resume (`failureCountUnknown`). So is one whose recovery
 * this failure interrupts before it was sent.
 */
export function failureStart<T extends LastResult>(
  monitor:
    | (RecoveringMonitor & { status: string; config?: object | null })
    | undefined,
  last: T | undefined,
): {
  last: T | undefined;
  flag?: 'maintenanceOnly' | 'failureCountUnknown';
} {
  const pending = monitor?.status === 'pending';
  const details = last?.details as
    (RecoveryState & { failureCountUnknown?: boolean }) | null | undefined;
  // The hold is kept on the monitor, with one location too.
  const hold = (
    monitor?.config as
      { aggregatedAlertState?: RecoveryHold } | null | undefined
  )?.aggregatedAlertState;
  const announced = last?.isUp
    ? owesRecovery(
        {
          ...details,
          ...last,
          recoveryHeldAt: hold?.recoveryHeldAt,
          recoveryHeldKey: hold?.recoveryHeldKey,
        },
        monitor,
      )
    : details?.failureCountUnknown === true ||
      (pending && (last?.alertsSentForFailure ?? 0) > 0);
  return {
    last: pending ? undefined : last,
    flag: announced
      ? 'failureCountUnknown'
      : pending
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
  recoveryOwed = false,
): string | undefined {
  const stored = (last?.details as { outageKey?: unknown } | null | undefined)
    ?.outageKey;
  const carried = typeof stored === 'string' ? stored : undefined;
  // A failure inside a window never starts an outage: it keeps one already open before the window, and
  // otherwise has no key, so the first failure after the window opens a fresh one. One that interrupts a recovery
  // still due keeps its key too: the hold of that recovery is found by it.
  if (!isUp && inMaintenance)
    return (last && !last.isUp) || recoveryOwed ? carried : undefined;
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
