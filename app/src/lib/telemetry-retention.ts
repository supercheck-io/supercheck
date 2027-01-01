// Age-based purge of operational telemetry. Rows that carry user-visible history
// (incident timeline, chat messages, Copilot action cards) are deliberately absent: they go with their parent via cascades.
// Each rule carries its own protection predicate so a purge can never remove the row the UI still reads.

export interface TelemetryRetentionRule {
  table: string;
  /** Column compared against the cutoff (indexed). */
  timeColumn: string;
  defaultDays: number;
  /** Extra predicate written over alias `{a}`; only rows satisfying it are deleted. */
  protect?: string;
  /** Floor for the per-run row cap, for tables that grow faster than the shared limit. */
  minSafetyLimit?: number;
}

export const TELEMETRY_RETENTION_RULES: readonly TelemetryRetentionRule[] = [
  {
    table: "private_agent_heartbeats",
    timeColumn: "created_at",
    defaultDays: 7,
    minSafetyLimit: 2_000_000, // 2,880 rows per agent per day at one heartbeat every 30s
    // Always keep each agent's newest heartbeat so "last seen" survives an idle agent.
    // A scalar top-1 lookup per candidate (agent, created_at index); a correlated EXISTS was planned as a hash semi join that read the whole table every run.
    protect: `{a}.id <> (SELECT n.id FROM private_agent_heartbeats n WHERE n.private_agent_id = {a}.private_agent_id ORDER BY n.created_at DESC, n.id DESC LIMIT 1)`,
  },
  {
    table: "private_agent_jobs",
    timeColumn: "created_at",
    defaultDays: 30,
    // Finished jobs only; keep each connector's newest job (the connector UI reads its last run).
    protect: `{a}.status IN ('completed', 'failed', 'cancelled', 'timed_out') AND ({a}.connector_id IS NULL OR EXISTS (SELECT 1 FROM private_agent_jobs n WHERE n.connector_id = {a}.connector_id AND (n.created_at, n.id) > ({a}.created_at, {a}.id)))`,
  },
  {
    table: "sre_service_health_snapshots",
    timeColumn: "window_end",
    defaultDays: 90,
    // The service views read the latest snapshot per service.
    protect: `EXISTS (SELECT 1 FROM sre_service_health_snapshots n WHERE n.service_id = {a}.service_id AND (n.window_end, n.id) > ({a}.window_end, {a}.id))`,
  },
  {
    table: "sre_service_dependency_observations",
    timeColumn: "observed_at",
    defaultDays: 90,
  },
  {
    table: "sre_alert_events",
    timeColumn: "fired_at",
    defaultDays: 90,
    // Linked events are part of an incident's history (the link row cascades from the event).
    protect: `{a}.status <> 'firing' AND NOT EXISTS (SELECT 1 FROM sre_incident_alerts a WHERE a.alert_event_id = {a}.id)`,
  },
  {
    // Outbox events; their deliveries cascade. Shares the delivery retention setting.
    table: "status_page_notification_events",
    timeColumn: "created_at",
    defaultDays: 30,
    protect: `{a}.expanded_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM status_page_notification_deliveries d WHERE d.event_id = {a}.id AND d.status NOT IN ('delivered', 'failed', 'skipped'))`,
  },
  {
    // Alert receipts of worker-aggregated monitor check groups. A group's retries and late regions end
    // within about 80 minutes, so two weeks is ample; deleting a receipt never deletes check results.
    table: "monitor_group_evaluations",
    timeColumn: "created_at",
    defaultDays: 14,
    // A receipt-less group older than a day is dropped only if the monitor holds a newer check, and a processed
    // receipt is mirrored onto a result row; keep receipts past that window (at least 2 days) so a purge never re-applies a group.
  },
  {
    // Incident signals from monitor-control. The incident sweep reads only the last two days of them.
    table: "monitor_incident_signals",
    timeColumn: "created_at",
    defaultDays: 7,
  },
  {
    // Recorded deploys feed the service views and AI SRE evidence; 13 months covers a year-on-year look.
    table: "sre_service_deployments",
    timeColumn: "deployed_at",
    defaultDays: 395,
    // Keep each service's latest deploy so "last deployed" survives a quiet service.
    protect: `EXISTS (SELECT 1 FROM sre_service_deployments n WHERE n.service_id = {a}.service_id AND (n.deployed_at, n.id) > ({a}.deployed_at, {a}.id))`,
  },
  {
    // Pages and shift notices. The page log shows the newest 200 and 30 days of numbers.
    table: "on_call_deliveries",
    timeColumn: "created_at",
    defaultDays: 90,
    protect: `{a}.status <> 'pending'`,
  },
  {
    // Started phone calls, counted per calendar month: never less than 32 days.
    table: "on_call_calls",
    timeColumn: "started_at",
    defaultDays: 40,
  },
  {
    // Copilot chats idle this long; their messages and action cards go with them (cascade). Any new message
    // moves updated_at, so a chat still in use is never removed. A small table: one row per chat.
    table: "sre_chat_conversations",
    timeColumn: "updated_at",
    defaultDays: 90,
  },
  {
    // Given-up status page addresses. Past the hold (ADDRESS_HOLD_DAYS) a row has no effect.
    table: "status_page_released_addresses",
    timeColumn: "released_at",
    defaultDays: 31,
  },
];

/** Integer in [min, max] from a raw value; anything else (NaN, negative, too large) falls back with a warning. */
export function clampInt(
  raw: string | number | undefined,
  { min, max, fallback, name }: { min: number; max: number; fallback: number; name: string },
): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min && n <= max) return n;
  console.warn(`[DATA_LIFECYCLE] ${name}=${raw} is outside ${min}..${max}; using ${fallback}`);
  return fallback;
}

export const resolveBatchSize = (raw?: string | number) =>
  clampInt(raw, { min: 1, max: 10_000, fallback: 1000, name: "telemetry batch size" });
export const resolveSafetyLimit = (raw?: string | number) =>
  clampInt(raw, { min: 1, max: 100_000_000, fallback: 200_000, name: "telemetry safety limit" });

export type Row = Record<string, unknown>;
/** Runs one statement and returns its rows. */
export type Runner = (statement: string) => Promise<Row[]>;

const cutoff = (days: number) =>
  `now() - make_interval(days => ${days})`; // timestamptz columns
const protectFor = (rule: TelemetryRetentionRule, alias: string) =>
  rule.protect ? ` AND ${rule.protect.replaceAll("{a}", alias)}` : "";

export interface Cursor {
  time: string;
  id: string;
}

function assertPositive(...n: number[]) {
  if (n.some((v) => !Number.isInteger(v) || v < 1))
    throw new Error("days and batchSize must be positive integers");
}

/**
 * One batch: lock up to `batchSize` eligible rows past the cursor (SKIP LOCKED, so rows an ingest
 * transaction holds are left alone), then delete them re-checking the predicates under the lock.
 * Returns how many rows were picked, deleted and the last picked (time, id) for keyset paging.
 */
export function buildPurgeBatchSql(
  rule: TelemetryRetentionRule,
  days: number,
  batchSize: number,
  cursor?: Cursor,
): string {
  assertPositive(days, batchSize);
  if (cursor && !(/^[0-9: .+-]+$/.test(cursor.time) && /^[0-9a-f-]{36}$/.test(cursor.id)))
    throw new Error("invalid cursor");
  const t = rule.timeColumn;
  const after = cursor ? ` AND (y.${t}, y.id) > ('${cursor.time}'::timestamptz, '${cursor.id}'::uuid)` : "";
  return `WITH picked AS (SELECT y.id, y.${t} AS t FROM ${rule.table} y WHERE y.${t} < ${cutoff(days)}${after}${protectFor(rule, "y")} ORDER BY y.${t}, y.id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED), del AS (DELETE FROM ${rule.table} z WHERE z.id IN (SELECT id FROM picked) AND z.${t} < ${cutoff(days)}${protectFor(rule, "z")} RETURNING z.id) SELECT (SELECT count(*) FROM picked)::int AS picked, (SELECT count(*) FROM del)::int AS deleted, (SELECT t::text FROM picked ORDER BY t DESC, id DESC LIMIT 1) AS last_time, (SELECT id::text FROM picked ORDER BY t DESC, id DESC LIMIT 1) AS last_id`;
}

export function buildCountSql(rule: TelemetryRetentionRule, days: number): string {
  assertPositive(days);
  return `SELECT count(*)::int AS n FROM ${rule.table} y WHERE y.${rule.timeColumn} < ${cutoff(days)}${protectFor(rule, "y")}`;
}

/** Deletes in bounded keyset-paged batches until nothing is left past the cursor or `maxRecords` is reached. */
export async function purgeTelemetryTable(
  run: Runner,
  rule: TelemetryRetentionRule,
  opts: { days?: number; batchSize: number; maxRecords: number; pauseMs?: number },
): Promise<number> {
  const days = opts.days ?? rule.defaultDays;
  const limit = Math.max(opts.maxRecords, rule.minSafetyLimit ?? 0);
  let total = 0;
  let cursor: Cursor | undefined;
  while (total < limit) {
    const size = Math.min(opts.batchSize, limit - total);
    const [row] = await run(buildPurgeBatchSql(rule, days, size, cursor));
    const picked = Number(row?.picked ?? 0);
    total += Number(row?.deleted ?? 0);
    if (picked < size || !row?.last_time) break;
    cursor = { time: String(row.last_time), id: String(row.last_id) };
    if (opts.pauseMs) await new Promise((r) => setTimeout(r, opts.pauseMs));
  }
  return total;
}
