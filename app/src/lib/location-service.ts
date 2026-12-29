import type {
  MonitoringLocation,
  LocationMetadata,
  LocationConfig,
} from "@/db/schema";

// Re-export key types for UI usage
export type { MonitoringLocation, LocationConfig };

/**
 * Build a metadata lookup from dynamic location data (e.g. from API/hook).
 */
export function buildLocationMetadataMap(
  locations: Array<{
    isEnabled?: boolean;
    code: string;
    name: string;
    region: string | null;
    flag: string | null;
    coordinates: { lat: number; lon: number } | null;
  }>
): Record<string, LocationMetadata> {
  const map: Record<string, LocationMetadata> = {};
  for (const loc of locations) {
    map[loc.code] = {
      code: loc.code,
      name: loc.isEnabled === false ? `${loc.name} (inactive)` : loc.name,
      region: loc.region || "",
      coordinates: loc.coordinates ?? undefined,
      flag: loc.flag ?? undefined,
    };
  }
  return map;
}

/**
 * Default location configuration for new monitors.
 * The `locations` array is intentionally empty — the actual location(s) are
 * resolved at runtime by `resolveDefaultMonitorLocations()`, which respects
 * the hosting mode (self-hosted = "local" fallback, cloud = first enabled).
 * Setting `enabled: false` means single-location mode; the array is only
 * a UI hint and is overwritten when users interact with the location picker.
 */
export const DEFAULT_LOCATION_CONFIG: LocationConfig = {
  enabled: false,
  locations: [],
  threshold: 50, // Majority must be up
  strategy: "majority",
};

export function isMonitoringLocation(
  value: unknown
): value is MonitoringLocation {
  if (typeof value !== "string") {
    return false;
  }
  // With dynamic locations, any non-empty string is a valid location code
  return value.length > 0;
}

/**
 * Calculate the overall status based on location results and threshold.
 */
export function calculateAggregatedStatus(
  locationStatuses: Record<MonitoringLocation, boolean>,
  config: LocationConfig
): "up" | "down" | "partial" {
  const rawLocations = config.locations || [];
  if (rawLocations.length === 0) {
    return "down";
  }

  // Missing configured locations cannot satisfy an all-locations check.
  const effectiveLocations = Array.from(new Set(rawLocations));

  const upCount = effectiveLocations.filter(
    (loc) => locationStatuses[loc] === true
  ).length;
  const totalCount = effectiveLocations.length;
  const upPercentage = (upCount / totalCount) * 100;
  const threshold =
    typeof config.threshold === "number" ? config.threshold : 50;
  const anyUp = upCount > 0;

  // Apply strategy (default to "majority" if not specified)
  const strategy = config.strategy || "majority";
  switch (strategy) {
    case "all":
      if (upCount === totalCount) {
        return "up";
      }
      return anyUp ? "partial" : "down";
    case "any":
      return upCount > 0 ? "up" : "down";
    case "majority":
    default:
      if (upPercentage >= threshold) {
        return "up";
      }
      return anyUp ? "partial" : "down";
  }
}

/**
 * Format location status for display.
 */
export function formatLocationStatus(
  isUp: boolean,
  responseTimeMs?: number | null
): string {
  if (!isUp) {
    return "Down";
  }

  if (responseTimeMs !== null && responseTimeMs !== undefined) {
    return `${responseTimeMs}ms`;
  }

  return "Up";
}

/**
 * Get location health percentage based on recent results.
 */
export function calculateLocationHealth(
  totalChecks: number,
  upChecks: number
): number {
  if (totalChecks === 0) return 0;
  return Math.round((upChecks / totalChecks) * 100);
}

/**
 * Determine the color class for a location based on its health.
 */
export function getLocationHealthColor(healthPercentage: number): string {
  if (healthPercentage >= 95) return "text-success";
  if (healthPercentage >= 80) return "text-warning";
  return "text-failure";
}

/** Unknown historical codes remain readable without inventing geography or status. */
export function getLocationDisplayMetadata(
  code: string,
  metadata: Record<string, LocationMetadata>,
): LocationMetadata {
  return metadata[code] ?? {
    code,
    name: code.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()),
    region: "",
  };
}

/** The same settings without locations that no longer exist; the first one there is when none is left. */
export function withoutGoneLocations(config: LocationConfig, available: string[]): LocationConfig {
  const chosen: string[] = config.locations || [];
  if (!config.enabled || !chosen.length || !available.length) return config;
  const left = chosen.filter((code) => available.includes(code));
  return left.length === chosen.length ? config : { ...config, locations: (left.length ? left : [available[0]]) as LocationConfig["locations"] };
}
