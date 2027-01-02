import { NextResponse } from "next/server";
import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { db } from "@/utils/db";
import { monitorNotificationSettings, monitors, notificationProviders, tests } from "@/db/schema";
import type { AlertConfig, MonitorConfig } from "@/db/schema";
import { isUuid } from "@/lib/uuid";
import { channelsOptional } from "@/lib/incident-settings";
import { alertThresholdError } from "@/lib/alert-thresholds";
import { sanitizeString } from "@/lib/input-sanitizer";
import { monitorTargetForRead } from "@/lib/monitor-read-config";
import { MAX_CHECK_TIMEOUT_SECONDS } from "@/lib/monitor-validation";
import catalog from "@/lib/billing/plan-catalog.json";
import { normalizeWarningToggles } from "@/lib/alerts/warning-kinds";
import { HEARTBEAT_MAX_INTERVAL_MINUTES } from "@/lib/heartbeat/state";
import { isExecutionQueueError } from "@/lib/execution-errors";
import { buildExecutionQueueErrorResponse } from "@/lib/execution-api-responses";
import { parseRunbookUrl, RUNBOOK_URL_ERROR, safeRunbookUrl } from "@/lib/runbook-url";

/** Config keys the worker writes. A client replacing `config` must not wipe or forge them. */
export const WORKER_OWNED_CONFIG_KEYS = ["aggregatedAlertState", "sslLastCheckedAt", "sslCertificate", "sslProbeFailure", "sslAlertState", "aiEndpointState", "mcpState", "staleLocations"] as const;

export function preserveWorkerConfigKeys<T extends MonitorConfig | null | undefined>(
  existing: MonitorConfig | null | undefined,
  next: T,
): T {
  if (!next) return next;
  const merged: Record<string, unknown> = { ...next };
  for (const key of WORKER_OWNED_CONFIG_KEYS) {
    const stored = (existing as Record<string, unknown> | null | undefined)?.[key];
    if (stored === undefined) delete merged[key];
    else merged[key] = stored;
  }
  return merged as T;
}

/**
 * SQL value for `monitors.config` on update: the client's config, with every worker-owned key taken from the row's
 * CURRENT value inside the UPDATE itself (a client-sent copy is removed first; a key absent in the row stays absent).
 * preserveWorkerConfigKeys works from an earlier read, so a worker write in between would otherwise be undone.
 * `except` names keys deliberately deleted by this write (the stale SSL notice), which must not be restored.
 * Keys are a closed literal list, so interpolating them is safe.
 */
export function configKeepingWorkerKeys(config: unknown, configColumn: unknown, except: readonly string[] = []): SQL {
  const keys = WORKER_OWNED_CONFIG_KEYS.filter((k) => !except.includes(k));
  const list = sql.raw(keys.map((k) => `'${k}'`).join(", "));
  const all = sql.raw(WORKER_OWNED_CONFIG_KEYS.map((k) => `'${k}'`).join(", "));
  const col = configColumn as SQL;
  return sql`((${JSON.stringify(config ?? {})}::jsonb) - ARRAY[${all}]::text[]) || coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(coalesce(${col}, '{}'::jsonb)) e where e.key in (${list})), '{}'::jsonb)`;
}

/** The `config` SET value for a write that does not replace config but must still drop worker keys (a target-only change). */
export function configWithoutKeys(configColumn: unknown, keys: readonly string[]): SQL {
  return sql`${configColumn as SQL} - ARRAY[${sql.raw(keys.map((k) => `'${k}'`).join(", "))}]::text[]`;
}

/**
 * Worker-owned keys this write deliberately deletes instead of keeping from the row: the stale SSL notice, and the
 * MCP tool baseline when the server (target) or its login changes, so the first check on the new server is a fresh
 * baseline and history does not mix servers. `config` is the config being written (undefined: not replaced).
 */
export function workerKeysDroppedByWrite(
  stored: { target?: string | null; config?: unknown; alertConfig?: unknown } | null | undefined,
  next: { target?: string | null; config?: unknown; alertConfig?: unknown },
): string[] {
  // Decided from the saved settings, never from whether the earlier read had the key: the worker may write it
  // between that read and this update.
  const dropped: string[] = [];
  const storedConfig = (stored?.config ?? {}) as Record<string, unknown>;
  const nextConfig = next.config as Record<string, unknown> | undefined;
  if (nextConfig) {
    const alerts = (next.alertConfig === undefined ? stored?.alertConfig : next.alertConfig) as { enabled?: boolean; alertOnSslExpiration?: boolean } | null | undefined;
    const sslAlertsOn = nextConfig.enableSslCheck === true && alerts?.enabled === true && alerts.alertOnSslExpiration === true;
    if (!sslAlertsOn) dropped.push("sslAlertState");
  }
  const auth = (c: unknown) => {
    const a = (c as { mcp?: { auth?: Record<string, unknown> } } | undefined)?.mcp?.auth;
    return JSON.stringify([a?.type, a?.secretKey, a?.headerName]);
  };
  const targetChanged = next.target != null && next.target !== stored?.target;
  const authChanged = nextConfig !== undefined && auth(nextConfig) !== auth(storedConfig);
  if (targetChanged || authChanged) dropped.push("mcpState");
  return dropped;
}

/**
 * Drops the worker's pending "SSL certificate renewed" state when the saved settings no longer send SSL
 * alerts (SSL Check or SSL alerts off, or alerts off). Deletion is the only client-side change to a worker-owned
 * key, and it happens at write time so an old warning cannot fire a notice after the settings are turned back on.
 */
export function dropStaleSslAlertState<T extends MonitorConfig | null | undefined>(
  config: T,
  alertConfig: { enabled?: boolean; alertOnSslExpiration?: boolean } | null | undefined,
): T {
  const stored = (config as Record<string, unknown> | null | undefined)?.sslAlertState;
  if (stored === undefined) return config;
  const sslAlertsOn =
    (config as MonitorConfig).enableSslCheck === true && alertConfig?.enabled === true && alertConfig.alertOnSslExpiration === true;
  if (sslAlertsOn) return config;
  const { sslAlertState: _dropped, ...rest } = config as Record<string, unknown>;
  return rest as T;
}

type Raw = Record<string, unknown>;
export type NormalizedAlertConfig = Result<AlertConfig>;
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * One alertConfig shape for every monitor write path (create, both PUTs, PATCH). An omitted field takes the
 * stored value on update (`existing`), and the create default otherwise, so a round trip never flips a flag.
 * `monitorType` scopes `warnings` to the kinds valid for that type; without it no warnings are kept.
 */
export function normalizeMonitorAlertConfig(
  raw: Raw,
  existing?: Partial<AlertConfig> | null,
  monitorType?: string,
): NormalizedAlertConfig {
  const thresholdError = alertThresholdError(raw);
  if (thresholdError) return { ok: false, error: thresholdError };
  const prior = (existing ?? {}) as Record<string, unknown>;
  const flag = (key: string, fallback: boolean) =>
    raw[key] !== undefined ? Boolean(raw[key]) : typeof prior[key] === "boolean" ? (prior[key] as boolean) : fallback;
  const optionalBool = (key: string) =>
    typeof raw[key] === "boolean" ? (raw[key] as boolean) : typeof prior[key] === "boolean" ? (prior[key] as boolean) : undefined;
  const providers = Array.isArray(raw.notificationProviders)
    ? raw.notificationProviders
    : Array.isArray(prior.notificationProviders) ? prior.notificationProviders : [];
  const num = (key: string) => (raw[key] as number | undefined | null) ?? (prior[key] as number | undefined) ?? 1;
  const severity = raw.incidentSeverity;
  if (severity != null && severity !== "" && !["sev1", "sev2", "sev3", "sev4"].includes(severity as string)) {
    return { ok: false, error: "incidentSeverity must be one of sev1, sev2, sev3, sev4" };
  }
  // Omitted keeps the stored link; null or "" clears it.
  const runbookUrl = parseRunbookUrl(raw.runbookUrl !== undefined ? raw.runbookUrl : safeRunbookUrl(prior.runbookUrl));
  if (runbookUrl === null) return { ok: false, error: RUNBOOK_URL_ERROR };
  if (providers.some((id) => typeof id !== "string" || !isUuid(id))) {
    return { ok: false, error: "Notification provider IDs must be valid UUIDs" };
  }
  // Canonical (lowercase, de-duplicated) so validation, storage and the delivery rows agree on one spelling.
  const canonicalProviders = Array.from(new Set((providers as string[]).map((id) => id.toLowerCase())));
  const warnings = monitorType === undefined
    ? undefined
    : normalizeWarningToggles(monitorType, raw.warnings !== undefined ? raw.warnings : prior.warnings);
  return {
    ok: true,
    value: {
      enabled: flag("enabled", false),
      notificationProviders: canonicalProviders,
      alertOnFailure: flag("alertOnFailure", true),
      alertOnRecovery: flag("alertOnRecovery", true),
      alertOnSslExpiration: flag("alertOnSslExpiration", false),
      // Heartbeat: one missed run is one failure and one ping recovers (spec 4.6); thresholds are not editable.
      failureThreshold: monitorType === "heartbeat" ? 1 : num("failureThreshold"),
      recoveryThreshold: monitorType === "heartbeat" ? 1 : num("recoveryThreshold"),
      customMessage: typeof raw.customMessage === "string" ? raw.customMessage : typeof prior.customMessage === "string" ? prior.customMessage : "",
      incidentEnabled: optionalBool("incidentEnabled"),
      incidentSeverity: ["sev1", "sev2", "sev3", "sev4"].includes(raw.incidentSeverity as string)
        ? (raw.incidentSeverity as AlertConfig["incidentSeverity"])
        // null is Auto; an omitted severity keeps the stored one.
        : raw.incidentSeverity !== null && ["sev1", "sev2", "sev3", "sev4"].includes(prior.incidentSeverity as string)
          ? (prior.incidentSeverity as AlertConfig["incidentSeverity"])
          : undefined,
      autoResolveIncident: optionalBool("autoResolveIncident"),
      ...(runbookUrl ? { runbookUrl } : {}),
      ...(warnings ? { warnings } : {}),
    },
  };
}

/** Create-time alert defaults for MCP monitors: page after 2 failures, open a sev2 incident, auto-resolve. */
export function withMcpAlertDefaults(type: unknown, raw: Raw): Raw {
  if (type !== "mcp_server") return raw;
  return {
    ...raw,
    failureThreshold: raw.failureThreshold ?? 2,
    incidentSeverity: raw.incidentSeverity || "sev2",
    incidentEnabled: raw.incidentEnabled ?? true,
    autoResolveIncident: raw.autoResolveIncident ?? true,
  };
}

/** The audit trail has no credentials of a target, and an MCP endpoint as its host only: the path can identify a tenant or carry a key. */
export function monitorAuditTarget(type: unknown, target: string | null | undefined): string | null | undefined {
  if (type !== "mcp_server" || !target) return monitorTargetForRead(target, false);
  try {
    return new URL(target.trim()).host;
  } catch {
    return null;
  }
}

/**
 * Create defaults for a heartbeat (spec 4.5): a missed run is one failure, one ping recovers, it opens a sev2
 * incident that auto-resolves, and the late-ping warning is off. Fields the client set are kept.
 */
export function heartbeatCreateAlertConfig(config: AlertConfig | null): AlertConfig {
  const base: AlertConfig = config ?? {
    enabled: false,
    notificationProviders: [],
    alertOnFailure: true,
    alertOnRecovery: true,
    alertOnSslExpiration: false,
    failureThreshold: 1,
    recoveryThreshold: 1,
    customMessage: "",
  };
  return {
    ...base,
    alertOnSslExpiration: false,
    failureThreshold: 1,
    recoveryThreshold: 1,
    incidentEnabled: base.incidentEnabled ?? true,
    incidentSeverity: base.incidentSeverity ?? "sev2",
    autoResolveIncident: base.autoResolveIncident ?? true,
    warnings: { heartbeat_late: false, ...base.warnings },
  };
}

/** A heartbeat stores a ping token and runtime state instead of a target, so the type is fixed on either side. */
export function monitorTypeChangeError(storedType: string, nextType: unknown): string | null {
  if (nextType === undefined || nextType === storedType) return null;
  return storedType === "heartbeat" || nextType === "heartbeat"
    ? "type cannot be changed to or from heartbeat; create a new monitor instead"
    : null;
}

/** Rules for an enabled alertConfig: a channel (unless incidents are on), within the cap, and at least one alert type. */
export function enabledAlertConfigError(config: AlertConfig): string | null {
  if (!config.enabled) return null;
  // Incidents need no channel, so an incident-only monitor may have none.
  if (config.notificationProviders.length === 0 && !channelsOptional(config)) {
    return "At least one notification channel must be selected when alerts are enabled";
  }
  const max = parseInt(process.env.MAX_MONITOR_NOTIFICATION_CHANNELS || "10", 10);
  if (config.notificationProviders.length > max) return `You can only select up to ${max} notification channels`;
  // Warnings are already scoped to the monitor type by normalizeMonitorAlertConfig; an enabled one is an alert type.
  const warningOn = Object.values(config.warnings ?? {}).includes(true);
  if (!config.alertOnFailure && !config.alertOnRecovery && !config.alertOnSslExpiration && !warningOn) {
    return "At least one alert type must be selected when alerts are enabled";
  }
  return null;
}

/** Provider ids that are not in this organization and project. */
export async function providerIdsOutsideProject(ids: string[], organizationId: string, projectId: string) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: notificationProviders.id })
    .from(notificationProviders)
    .where(
      and(
        inArray(notificationProviders.id, ids),
        eq(notificationProviders.organizationId, organizationId),
        eq(notificationProviders.projectId, projectId),
      ),
    );
  const valid = new Set(rows.map((row) => row.id));
  return ids.filter((id) => !valid.has(id));
}

export const INVALID_PROVIDERS_MESSAGE = "One or more notification providers are invalid or not accessible in this project";

/** Thrown inside a write transaction when a provider id is not in the project; the route answers 400. */
export class InvalidNotificationProvidersError extends Error {
  constructor() {
    super(INVALID_PROVIDERS_MESSAGE);
  }
}

type Tx = Pick<typeof db, "select" | "delete" | "insert">;

/** Replace the delivery rows inside the caller's transaction. Throws InvalidNotificationProvidersError, writing nothing. */
export async function syncMonitorProviderRows(
  tx: Tx,
  monitorId: string,
  ids: string[],
  organizationId: string,
  projectId: string,
  /** Ids the monitor already stored: if such a provider has since been deleted it is dropped, not an error. */
  storedIds: string[] = [],
): Promise<string[]> {
  let unique = Array.from(new Set(ids.map((id) => id.toLowerCase())));
  if (unique.length > 0) {
    const rows = await tx
      .select({ id: notificationProviders.id })
      .from(notificationProviders)
      .where(
        and(
          inArray(notificationProviders.id, unique),
          eq(notificationProviders.organizationId, organizationId),
          eq(notificationProviders.projectId, projectId),
        ),
      );
    const found = new Set(rows.map((row) => row.id));
    const stored = new Set(storedIds.map((id) => id.toLowerCase()));
    if (unique.some((id) => !found.has(id) && !stored.has(id))) throw new InvalidNotificationProvidersError();
    unique = unique.filter((id) => found.has(id));
  }
  await tx.delete(monitorNotificationSettings).where(eq(monitorNotificationSettings.monitorId, monitorId));
  if (unique.length > 0) {
    await tx
      .insert(monitorNotificationSettings)
      .values(unique.map((notificationProviderId) => ({ monitorId, notificationProviderId })))
      .onConflictDoNothing();
  }
  return unique;
}

/** Thrown inside a link/unlink transaction when the resulting alertConfig would be invalid; the route answers 400. */
export class AlertConfigConflictError extends Error {}

/**
 * Take the monitor row lock as the first statement of a link/unlink transaction, the same order updateMonitorHandler and
 * PUT use (monitor row, then delivery rows): concurrent links would otherwise each mirror a partial list, and a link
 * racing a PUT/PATCH could deadlock.
 */
export async function lockMonitorRow(tx: Pick<typeof db, "select">, monitorId: string): Promise<void> {
  await tx.select({ id: monitors.id }).from(monitors).where(eq(monitors.id, monitorId)).for("update");
}

/**
 * After a single link is added or removed, bring alertConfig.notificationProviders (what the UI shows) in line with
 * the delivery rows (what the worker uses), in the caller's transaction. A monitor with no alertConfig gets the defaults.
 */
export async function mirrorProviderRowsToAlertConfig(tx: Pick<typeof db, "select" | "update">, monitorId: string): Promise<void> {
  const rows = await tx
    .select({ id: monitorNotificationSettings.notificationProviderId })
    .from(monitorNotificationSettings)
    .where(eq(monitorNotificationSettings.monitorId, monitorId));
  const [monitor] = await tx.select({ alertConfig: monitors.alertConfig, type: monitors.type }).from(monitors).where(eq(monitors.id, monitorId));
  if (!monitor) return;
  const normalized = normalizeMonitorAlertConfig({ notificationProviders: rows.map((row) => row.id) }, monitor.alertConfig, monitor.type);
  if (!normalized.ok) return;
  // Unlinking the last channel of an enabled alert that cannot open incidents would leave an alert that never delivers.
  const invalid = enabledAlertConfigError(normalized.value);
  if (invalid) throw new AlertConfigConflictError(invalid);
  // updatedAt too, so an edit that read the monitor before this link is refused instead of undoing it.
  await tx.update(monitors).set({ alertConfig: normalized.value, updatedAt: new Date() }).where(eq(monitors.id, monitorId));
}

/**
 * An enabled synthetic monitor on an agent test needs workers with the agent fixture in every location it runs in
 * (the app rolls before the worker). Throws the `agent_workers_pending` ExecutionQueueError, which thrownStatusResponse maps to 503 AGENT_WORKERS_PENDING.
 */
export async function assertAgentMonitorRunnable(monitor: {
  type?: string | null;
  config?: MonitorConfig | null;
  projectId?: string | null;
  organizationId?: string | null;
}, testBecomingAgent = false): Promise<void> {
  const testId = monitor.config?.testId;
  if (monitor.type !== "synthetic_test" || typeof testId !== "string" || !isUuid(testId) || !monitor.projectId || !monitor.organizationId) return;
  if (!testBecomingAgent) {
    const test = await db.query.tests.findFirst({
      where: and(eq(tests.id, testId), eq(tests.projectId, monitor.projectId), eq(tests.organizationId, monitor.organizationId)),
      columns: { type: true },
    });
    if (test?.type !== "agent") return;
  }
  const [{ resolveMonitorLocations, isMonitorLocationResolutionError }, { assertAgentTestRunnable, monitorQueueName }] = await Promise.all([
    import("@/lib/monitor-location-routing"),
    import("@/lib/queue"),
  ]);
  try {
    const locations = await resolveMonitorLocations(monitor.config?.locationConfig ?? null, monitor.projectId, { monitorType: monitor.type });
    await assertAgentTestRunnable(locations.map(monitorQueueName));
  } catch (error) {
    // No eligible location is a config error the existing schedule path reports; it is not an agent-rollout condition.
    if (error instanceof Error && !isExecutionQueueError(error) && isMonitorLocationResolutionError(error.message)) return;
    throw error;
  }
}

/** Switching a test to `agent` makes every enabled, running synthetic monitor on it an agent monitor: gate them before the write. */
export async function assertAgentTestSwitchRunnable(testId: string, organizationId: string, projectId: string): Promise<void> {
  const rows = await db
    .select({ type: monitors.type, config: monitors.config, projectId: monitors.projectId, organizationId: monitors.organizationId })
    .from(monitors)
    .where(and(
      eq(monitors.type, "synthetic_test"),
      eq(monitors.projectId, projectId),
      eq(monitors.organizationId, organizationId),
      eq(monitors.enabled, true),
      ne(monitors.status, "paused"),
      sql`${monitors.config}->>'testId' = ${testId}`,
    ));
  for (const row of rows) await assertAgentMonitorRunnable(row, true);
}

/** True when the test belongs to this project and organization. */
export async function testInProject(testId: unknown, organizationId: string, projectId: string): Promise<boolean> {
  if (typeof testId !== "string") return false;
  const test = await db.query.tests.findFirst({
    where: and(eq(tests.id, testId), eq(tests.projectId, projectId), eq(tests.organizationId, organizationId)),
    columns: { id: true },
  });
  return Boolean(test);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * PATCH merge semantics (RFC 7396): objects merge recursively, arrays and scalars replace, and an
 * explicit null deletes the key. Inputs are not mutated.
 */
export function mergePatch<T extends Record<string, unknown>>(target: T, patch: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (value === null) delete out[key];
    else if (isPlainObject(value)) out[key] = mergePatch(isPlainObject(out[key]) ? out[key] : {}, value);
    else out[key] = value;
  }
  return out as T;
}

/** An update may omit the name, but never blank it (create already rejects an empty name). */
export function monitorNameError(name: unknown): string | null {
  if (name === undefined) return null;
  if (typeof name !== "string" || !name.trim() || [...name].length > 255) return "name must be 1-255 characters";
  // Names reach alert emails, webhooks and chat messages, where a line break could forge extra lines or headers.
  if (/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(name)) return "name must not contain control characters or line breaks";
  // The sanitizer would silently delete these (tags with their content, event handlers, javascript:, ${...}); refuse instead.
  // on...= is only an event handler inside a tag, so plain names such as "onboarding=ok" stay valid.
  return sanitizeString(name, { eventHandlers: name.includes("<") }) !== name.trim() ? "name must not contain HTML tags, scripts, event handlers or ${...} expressions" : null;
}

/** Synthetic checks run a full browser test, so plans and the form advertise a 5-minute floor. */
export const SYNTHETIC_MIN_FREQUENCY_MINUTES = catalog.syntheticMinIntervalMinutes;

/** Checks the stored-or-new type against the stored-or-new frequency, so changing either one is covered. */
export function syntheticFrequencyError(type: unknown, frequencyMinutes: unknown): string | null {
  if (type !== "synthetic_test" || frequencyMinutes === undefined || frequencyMinutes === null) return null;
  const minutes = Number(frequencyMinutes);
  return !Number.isFinite(minutes) || minutes < SYNTHETIC_MIN_FREQUENCY_MINUTES
    ? `Synthetic monitors can run no more often than every ${SYNTHETIC_MIN_FREQUENCY_MINUTES} minutes`
    : null;
}

/** The same rule on an update. An unchanged pair passes, so a legacy monitor can still be paused, renamed or sent back whole. */
export function syntheticFrequencyUpdateError(
  sent: { type?: unknown; frequencyMinutes?: unknown },
  stored: { type: unknown; frequencyMinutes: unknown },
): string | null {
  const type = sent.type ?? stored.type;
  const frequencyMinutes = sent.frequencyMinutes ?? stored.frequencyMinutes;
  if (type === stored.type && frequencyMinutes === stored.frequencyMinutes) return null;
  return syntheticFrequencyError(type, frequencyMinutes);
}

export const MIN_FREQUENCY_MINUTES = 1;
export const MAX_FREQUENCY_MINUTES = 1440;

/** One frequency rule for every write path: a whole number of minutes, 1 to 1440 (a heartbeat interval up to 31 days). */
export function frequencyMinutesError(value: unknown, monitorType?: unknown): string | null {
  const max = monitorType === "heartbeat" ? HEARTBEAT_MAX_INTERVAL_MINUTES : MAX_FREQUENCY_MINUTES;
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_FREQUENCY_MINUTES && value <= max
    ? null
    : `frequencyMinutes must be a whole number between ${MIN_FREQUENCY_MINUTES} and ${max} minutes`;
}

/**
 * A check that may run longer than the interval overlaps the next one. Only a change that makes the pair worse is
 * rejected, so a stored monitor whose timeout already exceeds its interval keeps saving unrelated edits (the form
 * always sends the full config) and any change that narrows the gap is allowed. `previous` is null on create.
 */
export function timeoutFrequencyError(
  previous: { config: MonitorConfig | null | undefined; frequencyMinutes: number } | null,
  next: { config: MonitorConfig | null | undefined; frequencyMinutes: unknown },
): string | null {
  const timeout = next.config?.timeoutSeconds;
  if (typeof timeout !== "number") return null;
  const priorTimeout = previous?.config?.timeoutSeconds;
  // Checks stop at the cycle deadline's per-check ceiling (the worker caps them there too); a stored, longer
  // timeout keeps saving, but none may be set above the ceiling or raised further.
  if (timeout > MAX_CHECK_TIMEOUT_SECONDS && !(typeof priorTimeout === "number" && timeout <= priorTimeout)) {
    return `config.timeoutSeconds must be at most ${MAX_CHECK_TIMEOUT_SECONDS} seconds`;
  }
  if (typeof next.frequencyMinutes !== "number") return null;
  const excess = timeout - next.frequencyMinutes * 60;
  if (excess <= 0) return null;
  const priorExcess = typeof priorTimeout === "number" && previous ? priorTimeout - previous.frequencyMinutes * 60 : 0;
  if (excess <= priorExcess) return null;
  return `config.timeoutSeconds (${timeout}) cannot exceed the check interval of ${next.frequencyMinutes * 60} seconds`;
}

/**
 * Name and customMessage cleanup shared by create, both PUTs and PATCH. The target and credentials are never rewritten
 * (a password such as `ab${x}` or a `?token=ab${x}` query must reach the check as typed); the target is validated instead
 * (URL shape, target policy, length). It is only ever rendered as escaped React text, and a link is only built from a validated http(s) URL.
 */
export function sanitizeMonitorFields(body: Record<string, unknown>): void {
  // Trim only: the target is validated (length, control characters, shape, policy), never rewritten.
  if (typeof body.target === "string") body.target = body.target.trim();
  // The name is only trimmed here: monitorNameError rejects one the sanitizer would change, so nothing is dropped silently.
  if (typeof body.name === "string") body.name = body.name.trim();
  const alert = body.alertConfig as Record<string, unknown> | null | undefined;
  if (alert && typeof alert.customMessage === "string" && alert.customMessage) {
    // Kept as typed, like a job's: every channel and page escapes it. PostgreSQL refuses \0 in jsonb.
    alert.customMessage = alert.customMessage.slice(0, 100_000).replace(/[\0-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
  }
}

/** A synthetic monitor's target names its test: a write that changes the test, or sends another target, keeps them equal. */
export function keepSyntheticTarget(
  update: { type?: unknown; target?: unknown; config?: unknown },
  current: { type: string; config?: unknown },
): void {
  if ((update.type ?? current.type) !== "synthetic_test") return;
  if (update.type === undefined && update.target === undefined && update.config === undefined) return;
  const testId = ((update.config ?? current.config) as { testId?: unknown } | null | undefined)?.testId;
  if (typeof testId === "string") update.target = testId;
}

/** Services throw plain `{ statusCode, message }` objects; map them to a response instead of a 500. */
export function thrownStatusResponse(error: unknown): NextResponse | null {
  if (isExecutionQueueError(error)) return buildExecutionQueueErrorResponse(error);
  if (!error || typeof error !== "object" || error instanceof Error) return null;
  const { statusCode, message, errors } = error as { statusCode?: unknown; message?: unknown; errors?: unknown };
  if (typeof statusCode !== "number" || statusCode < 400 || statusCode > 599) return null;
  return NextResponse.json(
    { error: typeof message === "string" ? message : "Request failed", ...(errors ? { details: errors } : {}) },
    { status: statusCode },
  );
}

/** Rows are synced only when the write carries the provider list (or clears alertConfig), so drifted rows are not deleted by an unrelated threshold edit. */
export function alertProvidersSent(alertConfig: unknown): boolean {
  if (alertConfig === null) return true;
  return typeof alertConfig === "object" && !Array.isArray(alertConfig) && Object.hasOwn(alertConfig as object, "notificationProviders");
}

/** True when the stored job state disagrees with the row: an active monitor with no job id, or an inactive one that still has one. */
export function scheduleOutOfSync(row: { type?: string; enabled: boolean; status: string; frequencyMinutes: number; scheduledJobId: string | null }): boolean {
  // A heartbeat is never scheduled: the job pings in and the worker sweep evaluates it.
  const shouldRun = row.type !== "heartbeat" && row.enabled && row.status !== "paused" && row.frequencyMinutes > 0;
  return shouldRun !== Boolean(row.scheduledJobId);
}

/** After stale provider ids are dropped, the alert must still be valid (a channel unless incidents are on). */
export function assertKeptProvidersValid(config: AlertConfig, kept: string[]): void {
  const error = enabledAlertConfigError({ ...config, notificationProviders: kept });
  if (error) throw new AlertConfigConflictError(error);
}

export const SCHEDULE_FAILURE_MESSAGE = "Monitor saved, but updating the check schedule failed. Retry the request to reconcile it.";

/** The row is saved but the repeatable job could not be brought in line; routes answer 503 so the client retries. */
export class MonitorScheduleError extends Error {
  /** The committed row, so the route can still audit the change. */
  constructor(cause: unknown, readonly monitor?: typeof monitors.$inferSelect) {
    super(SCHEDULE_FAILURE_MESSAGE, { cause });
  }
}

export function scheduleFailureResponse(error: unknown): NextResponse | null {
  return error instanceof MonitorScheduleError ? NextResponse.json({ error: error.message }, { status: 503 }) : null;
}
