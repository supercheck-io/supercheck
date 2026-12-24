/**
 * A monitor's `locationConfig` without its defaults, or undefined when it selects nothing. In a config file, listing
 * locations is enough: a missing `enabled` means on, and pull leaves it out. Deploy writes it back.
 */
export function compactLocationConfig(locationConfig: Record<string, unknown>): Record<string, unknown> | undefined {
  const { enabled = true, ...loc } = locationConfig
  if (!enabled || !Array.isArray(loc.locations) || loc.locations.length === 0) return undefined
  if (loc.strategy === 'majority') delete loc.strategy
  if (loc.threshold === 50) delete loc.threshold
  return loc
}
