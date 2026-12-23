/** Minutes from the start of an outage to each alert of a monitor that is checked on an interval. */
export function checkAlertTiming(intervalMinutes: number, failureThreshold: number) {
  // The outage starts somewhere between two checks: right before one at best, right after one at worst.
  const first = { earliest: (failureThreshold - 1) * intervalMinutes, latest: failureThreshold * intervalMinutes };
  const gap = Math.max(5, 2 * failureThreshold);
  return { first, reminders: [gap * intervalMinutes, 3 * gap * intervalMinutes] as const };
}

/** The default grace period of a heartbeat: 20% of the interval, at least 5 minutes and at most 1 day. */
export function defaultGraceMinutes(intervalMinutes: number): number {
  return Math.min(1440, Math.max(5, Math.round(intervalMinutes * 0.2)));
}

/** Minutes after the last ping at which a heartbeat is late and then down. */
export function heartbeatTiming(intervalMinutes: number, graceMinutes = defaultGraceMinutes(intervalMinutes)) {
  return { late: intervalMinutes, down: intervalMinutes + graceMinutes };
}

export function formatMinutes(total: number): string {
  const parts = [
    [Math.floor(total / 1440), "day"],
    [Math.floor((total % 1440) / 60), "hour"],
    [total % 60, "minute"],
  ] as const;
  const text = parts.filter(([n]) => n > 0).map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`).join(" ");
  return text || "0 minutes";
}
