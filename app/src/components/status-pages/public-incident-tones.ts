// Colours for incident badges on the public status pages, shared by the incident list and
// the incident detail page so both read the same. Public pages are exempt from the token rule.

export type PublicIncidentStatus = "investigating" | "identified" | "monitoring" | "resolved" | "scheduled";
export type PublicIncidentImpact = "none" | "minor" | "major" | "critical";

export const INCIDENT_PILL =
  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap";

const GRAY = "border-gray-200 bg-gray-100 text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300";

export const INCIDENT_STATUS_DOT: Record<PublicIncidentStatus, string> = {
  investigating: "bg-amber-500",
  identified: "bg-orange-500",
  monitoring: "bg-blue-500",
  resolved: "bg-green-500",
  scheduled: "bg-purple-500",
};

export const INCIDENT_IMPACT_TONE: Record<PublicIncidentImpact, string> = {
  // Severity steps apart: amber, red tint, solid red, so Minor and Major never look alike.
  critical: "border-red-600 bg-red-600 text-white dark:border-red-500 dark:bg-red-600 dark:text-white",
  major: "border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300",
  minor: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300",
  none: GRAY,
};

// Maintenance is planned work, not an impact level: it gets its own blue pill.
export const MAINTENANCE_TONE =
  "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300";
export const isMaintenanceIncident = (incident: { scheduledFor?: Date | string | null; scheduledUntil?: Date | string | null }) =>
  !!(incident.scheduledFor && incident.scheduledUntil);

// Status pills stay neutral with a coloured dot, so they never read like the filled impact pill beside them.
export const INCIDENT_STATUS_PILL = GRAY;
export const incidentStatusDot = (status: string) =>
  INCIDENT_STATUS_DOT[status as PublicIncidentStatus] ?? "bg-gray-400";
export const incidentImpactTone = (impact: string) =>
  INCIDENT_IMPACT_TONE[impact as PublicIncidentImpact] ?? GRAY;
