import type { ComponentStatus, IncidentImpact, IncidentStatus } from "@/db/schema/types";
import { publicStatusPageName } from "@/lib/status-pages/public-name";

/**
 * Props the public status page client needs, and nothing else. They cross to anonymous browsers in the
 * RSC payload, so internal columns (position, monitoring config, custom domain, publication state) and
 * ids the page never reads are dropped.
 *
 * Ids kept because a browser action needs the real value:
 * - status page id: subscribe + the RSS/iCal feed URLs, which are keyed by UUID.
 * - component id: subscribe scope, React keys and uptime rows.
 * - incident id: the incident detail link and incident-scoped subscribe.
 * - affected component id: matches an incident to the component's uptime bar.
 * The incident update id is not needed on this page and is dropped.
 */

type PublicStatusPageRow = {
  id: string;
  name: string;
  headline?: string | null;
  pageDescription?: string | null;
  supportUrl?: string | null;
  timezone?: string | null;
  language?: string | null;
  createdAt?: Date | null;
  cssBodyBackgroundColor?: string | null;
  cssFontColor?: string | null;
  cssLightFontColor?: string | null;
  cssBorderColor?: string | null;
  cssNoData?: string | null;
  cssGreens?: string | null;
  cssYellows?: string | null;
  cssOranges?: string | null;
  cssBlues?: string | null;
  cssReds?: string | null;
  faviconLogo?: string | null;
  transactionalLogo?: string | null;
  allowPageSubscribers?: boolean | null;
  allowIncidentSubscribers?: boolean | null;
  allowEmailSubscribers?: boolean | null;
  allowWebhookSubscribers?: boolean | null;
  allowSlackSubscribers?: boolean | null;
  allowRssFeed?: boolean | null;
};

type PublicComponentRow = {
  id: string;
  name: string;
  description?: string | null;
  status: ComponentStatus;
  showcase?: boolean | null;
  onlyShowIfDegraded?: boolean | null;
  startDate?: Date | null;
  createdAt?: Date | null;
  monitored?: boolean;
  dailyMetrics?: Array<{ date: string; totalChecks: number; successfulChecks: number }>;
  noRecentData?: boolean;
};

type PublicIncidentRow = {
  id: string;
  name: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  createdAt: Date | null;
  resolvedAt: Date | null;
  scheduledFor?: Date | null;
  scheduledUntil?: Date | null;
  updatedAt?: Date | null;
  openIntervals?: Array<[string, string | null]>;
  affectedComponents?: Array<{ id: string; newStatus?: string | null }>;
  latestUpdate?: { body: string; createdAt: Date | null } | null;
};

/** The status page fields the page renders; `customDomain`, `status`, `subdomain` and `updatedAt` are not among them. */
export function pickPublicStatusPage(page: PublicStatusPageRow) {
  return {
    id: page.id,
    // The internal title stays out of the public payload when a headline replaces it.
    name: publicStatusPageName(page),
    headline: page.headline ?? null,
    pageDescription: page.pageDescription ?? null,
    supportUrl: page.supportUrl ?? null,
    timezone: page.timezone ?? null,
    language: page.language ?? null,
    createdAt: page.createdAt ?? null,
    cssBodyBackgroundColor: page.cssBodyBackgroundColor ?? null,
    cssFontColor: page.cssFontColor ?? null,
    cssLightFontColor: page.cssLightFontColor ?? null,
    cssBorderColor: page.cssBorderColor ?? null,
    cssNoData: page.cssNoData ?? null,
    cssGreens: page.cssGreens ?? null,
    cssYellows: page.cssYellows ?? null,
    cssOranges: page.cssOranges ?? null,
    cssBlues: page.cssBlues ?? null,
    cssReds: page.cssReds ?? null,
    faviconLogo: page.faviconLogo ?? null,
    transactionalLogo: page.transactionalLogo ?? null,
    allowPageSubscribers: page.allowPageSubscribers,
    allowIncidentSubscribers: page.allowIncidentSubscribers,
    allowEmailSubscribers: page.allowEmailSubscribers,
    allowWebhookSubscribers: page.allowWebhookSubscribers,
    allowSlackSubscribers: page.allowSlackSubscribers,
    allowRssFeed: page.allowRssFeed,
  };
}

export function pickPublicComponents(components: PublicComponentRow[]) {
  return components.map((component) => ({
    id: component.id,
    name: component.name,
    description: component.description ?? null,
    status: component.status,
    showcase: component.showcase ?? null,
    onlyShowIfDegraded: component.onlyShowIfDegraded ?? null,
    startDate: component.startDate ?? null,
    createdAt: component.createdAt ?? null,
    monitored: component.monitored,
    dailyMetrics: component.dailyMetrics,
    noRecentData: component.noRecentData,
  }));
}

export function pickPublicIncidents(incidents: PublicIncidentRow[]) {
  return incidents.map((incident) => ({
    id: incident.id,
    name: incident.name,
    status: incident.status,
    impact: incident.impact,
    createdAt: incident.createdAt,
    resolvedAt: incident.resolvedAt,
    scheduledFor: incident.scheduledFor,
    scheduledUntil: incident.scheduledUntil,
    updatedAt: incident.updatedAt,
    openIntervals: incident.openIntervals,
    affectedComponents: incident.affectedComponents?.map(({ id, newStatus }) => ({ id, newStatus })),
    latestUpdate: incident.latestUpdate
      ? { body: incident.latestUpdate.body, createdAt: incident.latestUpdate.createdAt }
      : null,
  }));
}

export function toPublicStatusPageProps(input: {
  statusPage: PublicStatusPageRow;
  components: PublicComponentRow[];
  incidents: PublicIncidentRow[];
}) {
  return {
    statusPage: pickPublicStatusPage(input.statusPage),
    components: pickPublicComponents(input.components),
    incidents: pickPublicIncidents(input.incidents),
  };
}
