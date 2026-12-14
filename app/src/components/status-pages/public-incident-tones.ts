// Colours for incident severity and status on the public status pages, shared by the incident list and
// the incident detail page so both read the same. Public pages are exempt from the token rule.

export type PublicIncidentStatus = "investigating" | "identified" | "monitoring" | "resolved" | "scheduled";
export type PublicIncidentImpact = "none" | "minor" | "major" | "critical";

export const INCIDENT_STATUS_DOT: Record<PublicIncidentStatus, string> = {
  investigating: "bg-amber-500",
  identified: "bg-orange-500",
  monitoring: "bg-blue-500",
  resolved: "bg-green-500",
  scheduled: "bg-purple-500",
};

// Maintenance is planned work, not an impact level: it gets its own blue.
export const isMaintenanceIncident = (incident: { scheduledFor?: Date | string | null; scheduledUntil?: Date | string | null }) =>
  !!(incident.scheduledFor && incident.scheduledUntil);

export const incidentStatusDot = (status: string) =>
  Object.hasOwn(INCIDENT_STATUS_DOT, status)
    ? INCIDENT_STATUS_DOT[status as PublicIncidentStatus]
    : "bg-gray-400";

// Severity follows the banner: minor amber, major orange, critical red.
// Incident cards carry severity as a coloured edge plus a coloured label, no pills.
export const INCIDENT_EDGE: Record<PublicIncidentImpact | "maintenance", string> = {
  critical: "bg-red-600",
  major: "bg-orange-500",
  minor: "bg-amber-400",
  maintenance: "bg-blue-500",
  none: "bg-gray-300 dark:bg-gray-600",
};
export const INCIDENT_LABEL: Record<PublicIncidentImpact | "maintenance", string> = {
  critical: "text-red-700 dark:text-red-400 font-semibold",
  major: "text-orange-700 dark:text-orange-400",
  minor: "text-amber-700 dark:text-amber-400",
  maintenance: "text-blue-700 dark:text-blue-400",
  none: "text-gray-600 dark:text-gray-400",
};
export const incidentSeverityKey = (incident: { impact: string; scheduledFor?: Date | string | null; scheduledUntil?: Date | string | null }) =>
  isMaintenanceIncident(incident)
    ? "maintenance"
    : (Object.hasOwn(INCIDENT_EDGE, incident.impact) ? incident.impact : "none") as PublicIncidentImpact;

/** Compact, localised length of an incident: "45 min", "3 hr 10 min", "4 days". */
export function formatIncidentDuration(locale: string, from: Date | string, to: Date | string): string {
  const minutes = Math.max(1, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60000));
  const unit = (value: number, u: "minute" | "hour" | "day") =>
    new Intl.NumberFormat(locale, { style: "unit", unit: u, unitDisplay: u === "day" ? "long" : "short" }).format(value);
  if (minutes < 60) return unit(minutes, "minute").replace(/\s/g, " ");
  if (minutes < 48 * 60) {
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return (m ? `${unit(h, "hour")} ${unit(m, "minute")}` : unit(h, "hour")).replace(/\s/g, " ");
  }
  const d = Math.floor(minutes / 1440), h = Math.floor((minutes % 1440) / 60);
  return (h ? `${unit(d, "day")} ${unit(h, "hour")}` : unit(d, "day")).replace(/\s/g, " ");
}

/**
 * Direction for a formatted value inside an RTL page. Bidi reorders a digits-only range such as "6:10 – 8:10" to
 * "8:10–6:10", so text with no right-to-left letters is isolated as LTR. Arabic-Indic digits sit in the same
 * Unicode block as Arabic letters, so only letters count: "٦:١٠ – ٨:١٠" is still digits and stays LTR.
 */
export function textDirection(text: string): "rtl" | "ltr" {
  return [...text].some((char) => /[\u0590-\u08FF]/.test(char) && /\p{L}/u.test(char)) ? "rtl" : "ltr";
}
