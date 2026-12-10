import type { LocationConfig } from "@/db/schema";
import {
  getWorkloadCapableLocationCodes,
  type LocationWorkload,
  getAllEnabledLocationCodes,
  getDefaultLocationCodes,
  getFirstDefaultLocationCode,
  getProjectAvailableLocationCodes,
  hasProjectLocationRestrictions,
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR,
} from "@/lib/location-registry";
import { getActiveWorkerQueueNames } from "@/lib/worker-registry";

const MONITOR_CONFIGURED_LOCATIONS_UNAVAILABLE_PREFIX =
  "Monitor has locations explicitly configured [";

const MONITOR_WORKLOAD_UNAVAILABLE_PREFIX = "Monitor locations unavailable for ";

export function isMonitorLocationResolutionError(errorMessage: string): boolean {
  return (
    errorMessage === PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR ||
    errorMessage.startsWith(MONITOR_CONFIGURED_LOCATIONS_UNAVAILABLE_PREFIX) ||
    errorMessage.startsWith(MONITOR_WORKLOAD_UNAVAILABLE_PREFIX)
  );
}

export interface ResolveMonitorLocationsOptions {
  /** Monitor type; synthetic (Playwright) monitors only resolve to browser-capable locations. */
  monitorType?: string | null;
}

/** Uptime probes need a monitor-capable location; synthetic monitors need a browser-capable one. */
export function getMonitorWorkload(monitorType?: string | null): LocationWorkload {
  return monitorType === "synthetic_test" ? "browser" : "monitor";
}

function workloadUnavailableError(workload: LocationWorkload): Error {
  return new Error(
    `${MONITOR_WORKLOAD_UNAVAILABLE_PREFIX}${workload === "browser" ? "browser checks" : "uptime checks"}: ` +
      "no eligible location supports this monitor type. Update the monitor's location " +
      "configuration or enable the capability for a location in Super Admin."
  );
}

/**
 * Resolve effective monitor locations from DB, with multi-tier fallback.
 * Validates configured locations against enabled locations in the DB,
 * falling back to defaults -> all enabled -> first default location if none are valid.
 * When projectId is provided, further restricts to project-allowed locations.
 * Note: "local" location is only available in self-hosted mode.
 */
export async function resolveMonitorLocations(
  locationConfig: LocationConfig | null,
  projectId?: string,
  options: ResolveMonitorLocationsOptions = {}
): Promise<string[]> {
  const workload = getMonitorWorkload(options.monitorType);
  if (!locationConfig || !locationConfig.enabled) {
    return resolveDefaultMonitorLocations(projectId, options);
  }

  // Stored data may predate validation: anything but a list of codes counts as no selection.
  const configuredLocations = Array.isArray(locationConfig.locations)
    ? locationConfig.locations.filter((code): code is string => typeof code === "string")
    : [];
  if (configuredLocations.length === 0) {
    return resolveDefaultMonitorLocations(projectId, options);
  }

  // Uptime keeps selections in regions that later lost the capability until the capability check below.
  const enabledCodes = new Set(
    workload === "monitor"
      ? await getAllEnabledLocationCodes()
      : await getWorkloadCapableLocationCodes(workload)
  );
  let validLocations = Array.from(
    new Set(configuredLocations.filter((location) => enabledCodes.has(location)))
  );

  if (projectId && validLocations.length > 0) {
    const projectCodes = new Set(await getProjectAvailableLocationCodes(projectId));
    validLocations = validLocations.filter((location) => projectCodes.has(location));
  }

  if (validLocations.length === 0) {
    // Saved selections are never rewritten; surface a configuration error. Only uptime monitors
    // whose enabled regions all lost the capability fall back to defaults (below).
    throw new Error(
      `${MONITOR_CONFIGURED_LOCATIONS_UNAVAILABLE_PREFIX}${configuredLocations.join(", ")}] ` +
        `but none are currently enabled${workload === "browser" ? " and browser-capable" : ""}` +
        `${projectId ? " for this project" : ""}. ` +
        "Re-enable the locations or update the monitor's location configuration."
    );
  }

  if (workload === "monitor") {
    const capable = new Set(await getWorkloadCapableLocationCodes(workload));
    const capableLocations = validLocations.filter((location) => capable.has(location));
    return capableLocations.length > 0
      ? capableLocations
      : resolveDefaultMonitorLocations(projectId, options);
  }

  return validLocations;
}

/**
 * Get default monitor locations with a safety fallback chain:
 * default locations -> all enabled -> first default location.
 * Note: "local" is excluded in cloud-hosted mode via location-registry filtering.
 * When projectId is provided and the project has explicit restrictions,
 * filters the resolved defaults to only project-allowed codes.
 */
export async function resolveDefaultMonitorLocations(
  projectId?: string,
  options: ResolveMonitorLocationsOptions = {}
): Promise<string[]> {
  return resolveCapableDefaultMonitorLocations(projectId, getMonitorWorkload(options.monitorType));
}

/** True when an update resends the saved location selection: a code disabled or limited since it was saved must not block an unrelated edit. */
export function sameLocationSelection(nextConfig: unknown, storedConfig: unknown): boolean {
  const pick = (config: unknown) => {
    const lc = (config as { locationConfig?: { enabled?: unknown; locations?: unknown } | null } | null | undefined)?.locationConfig;
    return JSON.stringify([Boolean(lc?.enabled), Array.isArray(lc?.locations) ? lc.locations : null]);
  };
  return pick(nextConfig) === pick(storedConfig);
}

/**
 * Save-time check: which explicitly selected locations cannot run this monitor type.
 * Only applies when the location config is enabled (a disabled config falls back to
 * capable defaults at runtime). Saved selections are never rewritten — callers reject.
 */
export async function findUnsupportedMonitorLocations(
  locationConfig: LocationConfig | null | undefined,
  monitorType?: string | null
): Promise<string[]> {
  const workload = getMonitorWorkload(monitorType);
  // Stored data may predate validation: anything but a list of codes counts as no selection, as at runtime.
  const selected = Array.isArray(locationConfig?.locations)
    ? locationConfig.locations.filter((code): code is string => typeof code === "string")
    : [];
  if (!locationConfig?.enabled || selected.length === 0) return [];
  const capable = new Set(await getWorkloadCapableLocationCodes(workload));
  return selected.filter((code) => !capable.has(code));
}

/**
 * Selected codes the project may not use (unknown, disabled, or outside its
 * restrictions). Used on update routes so a project editor cannot probe codes
 * that belong to other projects or do not exist.
 */
export async function findLocationsOutsideProject(
  locationConfig: LocationConfig | null | undefined,
  projectId: string
): Promise<string[]> {
  // A disabled location config is inert (the wizard stores the single available
  // code with enabled:false), so a code that later becomes unavailable must not
  // block unrelated edits. It is re-resolved to the project's defaults at runtime.
  if (!locationConfig?.enabled) return [];
  // Non-string entries of a stored legacy list are ignored, as at runtime.
  const selected = Array.isArray(locationConfig.locations)
    ? locationConfig.locations.filter((code): code is string => typeof code === "string")
    : [];
  if (selected.length === 0) return [];
  const allowed = new Set(await getProjectAvailableLocationCodes(projectId));
  return selected.filter((code) => !allowed.has(code));
}

export function unsupportedMonitorLocationsMessage(
  codes: string[],
  monitorType?: string | null
): string {
  const label = getMonitorWorkload(monitorType) === "browser" ? "Browser checks are" : "Uptime checks are";
  return `${label} not available in: ${codes.join(", ")}`;
}

/**
 * Defaults: capable defaults, else all capable enabled locations, intersected with
 * project permissions. Never escapes project restrictions or falls back to an
 * incapable location. Uptime monitors without a capable default get one location:
 * the first capable by sort order.
 */
async function resolveCapableDefaultMonitorLocations(
  projectId: string | undefined,
  workload: LocationWorkload
): Promise<string[]> {
  const capable = new Set(await getWorkloadCapableLocationCodes(workload));
  const defaults = (await getDefaultLocationCodes()).filter((code) => capable.has(code));
  let resolved = defaults.length > 0 ? defaults : Array.from(capable);
  // Uptime monitors with no capable default use a single location, not every capable one.
  const single = workload === "monitor" && defaults.length === 0;
  // Self-hosted instances without a "local" row still resolve to it.
  if (resolved.length === 0 && workload === "monitor" && (await getAllEnabledLocationCodes()).length === 0) {
    resolved = [await getFirstDefaultLocationCode()];
  }

  if (projectId) {
    if (await hasProjectLocationRestrictions(projectId)) {
      const projectCodes = new Set(await getProjectAvailableLocationCodes(projectId, workload));
      if (projectCodes.size === 0) {
        const anyAllowed = await getProjectAvailableLocationCodes(projectId);
        if (anyAllowed.length === 0) throw new Error(PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR);
        throw workloadUnavailableError(workload);
      }
      const filtered = resolved.filter((code) => projectCodes.has(code));
      resolved = filtered.length > 0 ? filtered : Array.from(projectCodes);
    }
  }

  if (resolved.length === 0) throw workloadUnavailableError(workload);
  return single ? resolved.slice(0, 1) : Array.from(new Set(resolved));
}

/**
 * Split requested monitor locations into online and skipped sets.
 * A location is considered online only when:
 * - the app currently has a BullMQ queue object for that location, and
 * - at least one worker heartbeat advertises the matching regional queue.
 */
export async function partitionMonitorLocationsByAvailability(
  requestedLocations: string[],
  availableQueueLocations: Iterable<string>,
  buildQueueName: (location: string) => string
): Promise<{ enqueuedLocations: string[]; skippedLocations: string[] }> {
  const activeQueueNames = await getActiveWorkerQueueNames().catch((error) => {
    throw new Error(
      `Unable to verify active monitor workers: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  });

  const availableQueues = new Set(availableQueueLocations);
  const enqueuedLocations: string[] = [];
  const skippedLocations: string[] = [];

  for (const location of requestedLocations) {
    const queueName = buildQueueName(location);
    if (availableQueues.has(location) && activeQueueNames.has(queueName)) {
      enqueuedLocations.push(location);
    } else {
      skippedLocations.push(location);
    }
  }

  return { enqueuedLocations, skippedLocations };
}
