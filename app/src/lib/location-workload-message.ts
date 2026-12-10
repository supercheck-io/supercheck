/** The workloads a location can be asked to run (see location-registry). */
export type LocationWorkloadKind = "monitor" | "browser" | "k6";

/** Dependency-free so failure-reason code can list these user-facing messages without loading the database. */
export function workloadUnavailableMessage(workload: LocationWorkloadKind): string {
  switch (workload) {
    case "browser":
      return "Browser checks are not available in this region.";
    case "k6":
      return "Performance tests are not available in this region.";
    default:
      return "Uptime checks are not available in this region.";
  }
}
