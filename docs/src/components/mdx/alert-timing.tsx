"use client";

import { useId, useState } from "react";
import { checkAlertTiming, defaultGraceMinutes, formatMinutes, heartbeatTiming } from "../../lib/alert-timing";

type Option = readonly [value: number, label: string];

const CHECK_INTERVALS = [1, 5, 10, 15, 30, 60, 180, 720, 1440];
const THRESHOLDS = [1, 2, 3, 4, 5];
const PING_INTERVALS = [5, 15, 30, 60, 360, 1440, 10080];
const GRACES = [1, 5, 15, 30, 60, 360, 1440];
/** Select value for "leave the grace period as it is". */
const DEFAULT_GRACE = 0;

const minutes = (values: number[]): Option[] => values.map((value) => [value, formatMinutes(value)] as const);

function Select({ label, value, options, onChange }: { label: string; value: number; options: Option[]; onChange: (value: number) => void }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-10 w-full rounded-lg border border-fd-border bg-fd-background px-3 text-sm text-fd-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fd-ring"
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
}

function Rows({ rows }: { rows: [term: string, value: string][] }) {
  return (
    <dl aria-live="polite" className="divide-y divide-fd-border border-t border-fd-border">
      {rows.map(([term, value]) => (
        <div key={term} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 px-4 py-3">
          <dt className="text-sm text-fd-muted-foreground">{term}</dt>
          <dd className="text-sm font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CheckTiming() {
  const [interval, setInterval] = useState(5);
  const [threshold, setThreshold] = useState(1);
  const { first, reminders } = checkAlertTiming(interval, threshold);
  return (
    <>
      <div className="flex flex-col gap-4 p-4 sm:flex-row">
        <Select label="Check interval" value={interval} options={minutes(CHECK_INTERVALS)} onChange={setInterval} />
        <Select label="Failure Threshold" value={threshold} options={THRESHOLDS.map((n) => [n, String(n)] as const)} onChange={setThreshold} />
      </div>
      <Rows
        rows={[
          ["First alert after the outage starts", first.earliest === 0 ? `Within ${formatMinutes(first.latest)}` : `Between ${formatMinutes(first.earliest)} and ${formatMinutes(first.latest)}`],
          ["First reminder, if still down", `${formatMinutes(reminders[0])} after the first alert`],
          ["Second and last reminder", `${formatMinutes(reminders[1])} after the first alert`],
        ]}
      />
    </>
  );
}

function HeartbeatTiming() {
  const [interval, setInterval] = useState(1440);
  const [grace, setGrace] = useState(DEFAULT_GRACE);
  const { late, down } = heartbeatTiming(interval, grace === DEFAULT_GRACE ? undefined : grace);
  return (
    <>
      <div className="flex flex-col gap-4 p-4 sm:flex-row">
        <Select label="Expect a ping every" value={interval} options={minutes(PING_INTERVALS)} onChange={setInterval} />
        <Select
          label="Grace period"
          value={grace}
          options={[[DEFAULT_GRACE, `Default (${formatMinutes(defaultGraceMinutes(interval))})`], ...minutes(GRACES)]}
          onChange={setGrace}
        />
      </div>
      <Rows
        rows={[
          ["Late (no alert by default)", `${formatMinutes(late)} after the last ping`],
          ["Down, and you are alerted", `${formatMinutes(down)} after the last ping`],
        ]}
      />
    </>
  );
}

/** Lets readers pick their settings and see when an alert would arrive. */
export function AlertTiming({ kind }: { kind: "checks" | "heartbeat" }) {
  return (
    <div className="not-prose my-6 overflow-hidden rounded-xl border border-fd-border bg-fd-card text-fd-card-foreground">
      {kind === "checks" ? <CheckTiming /> : <HeartbeatTiming />}
    </div>
  );
}
