"use client";

import React, { useState } from "react";
import Image from "next/image";
import {
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  XCircle,
  Wrench,
  ChevronLeft,
  ChevronRight,
  Bell,
  CircleDashed,
} from "lucide-react";
import { SubscribeDialog } from "./subscribe-dialog";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { useStatusPageFavicon } from "./use-status-page-favicon";
import { useAutoRefresh } from "./use-auto-refresh";
import { useDocumentLanguage } from "./use-document-language";
import {
  getTranslations,
  type TranslationKeys,
  resolveStatusPageLanguage,
  translateIncidentStatus,
  translateIncidentImpact,
  getLocaleForLanguage,
} from "@/lib/status-page-translations";
import { SupportContactButton } from "./support-contact-button";
import {
  buildUptimeDays,
  type BarLevel,
  type DailyCheckCounts,
  type UptimeDay,
} from "@/lib/status-page-uptime";
import { formatUptime } from "@/lib/format-uptime";
import { StatusPageBranding } from "./status-page-branding";
import { formatMaintenanceWindow, pageDayKey, statusPageTimeZone } from "@/lib/incident-schedule";
import { BRANDED_CSS, bannerColors, brandedPageProps, resolveBranding } from "@/lib/status-page-branding";
import { IMPACT_BANNER_STATUS } from "@/lib/incident-impact";
import { formatIncidentDuration, INCIDENT_EDGE, INCIDENT_LABEL, incidentSeverityKey, incidentStatusDot, isMaintenanceIncident, textDirection } from "./public-incident-tones";

// Hex, because component colors get a hex alpha suffix below.
const NO_DATA_COLOR = "#9ca3af";

type ComponentStatus =
  | "operational"
  | "degraded_performance"
  | "partial_outage"
  | "major_outage"
  | "under_maintenance";
type IncidentStatus =
  | "investigating"
  | "identified"
  | "monitoring"
  | "resolved"
  | "scheduled";
type IncidentImpact = "none" | "minor" | "major" | "critical";

type StatusPage = {
  allowPageSubscribers?: boolean | null;
  allowIncidentSubscribers?: boolean | null;
  allowEmailSubscribers?: boolean | null;
  allowWebhookSubscribers?: boolean | null;
  allowSlackSubscribers?: boolean | null;
  allowRssFeed?: boolean | null;
  id: string;
  name: string;
  pageDescription: string | null;
  headline: string | null;
  supportUrl: string | null;
  createdAt: Date | null;
  cssGreens: string | null;
  cssYellows: string | null;
  cssOranges: string | null;
  cssBlues: string | null;
  cssReds: string | null;
  cssBodyBackgroundColor?: string | null;
  cssFontColor?: string | null;
  cssLightFontColor?: string | null;
  cssBorderColor?: string | null;
  cssNoData?: string | null;
  faviconLogo: string | null;
  transactionalLogo: string | null;
  language: string | null;
  timezone?: string | null;
};

type Component = {
  dailyMetrics?: DailyCheckCounts[];
  /** Linked monitors set the status and the bars; otherwise the bars come from status updates. */
  monitored?: boolean;
  startDate?: Date | null;
  createdAt?: Date | null;
  /** Every linked monitor stopped reporting, so the stored status is stale; it does not count toward the page status. */
  noRecentData?: boolean;
  id: string;
  name: string;
  description: string | null;
  status: ComponentStatus;
  showcase: boolean | null;
  onlyShowIfDegraded: boolean | null;
};

type HistoryDay<T> = { date: Date; key: string; isToday: boolean; incidents: T[] };
type HistoryRow<T> = { quiet: true; key: string; days: HistoryDay<T>[] } | { quiet: false; key: string; day: HistoryDay<T> };

/** Merges each run of past days without incidents into one row, so quiet weeks take one line. Today stays its own row. */
export function collapseQuietDays<T>(days: HistoryDay<T>[]): HistoryRow<T>[] {
  const rows: HistoryRow<T>[] = [];
  for (const day of days) {
    const last = rows[rows.length - 1];
    if (day.incidents.length > 0 || day.isToday) rows.push({ quiet: false, key: day.key, day });
    else if (last?.quiet) last.days.push(day);
    else rows.push({ quiet: true, key: `quiet-${day.key}`, days: [day] });
  }
  return rows;
}

type Incident = {
  id: string;
  name: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  createdAt: Date | null;
  resolvedAt: Date | null;
  scheduledFor?: Date | null;
  scheduledUntil?: Date | null;
  /** Periods the incident was open, from its status history, used by the uptime bars. */
  openIntervals?: Array<[string, string | null]>;
  latestUpdate: {
    body: string;
    createdAt: Date | null;
  } | null;
  affectedComponents?: Array<{
    id: string;
    newStatus?: string | null;
  }>;
  updatedAt?: Date | null;
};

type PublicStatusPageProps = {
  statusPage: StatusPage;
  components: Component[];
  incidents: Incident[];
  idOrSubdomain: string;
  hideBranding?: boolean;
  isPublicView?: boolean;
  /** When the server read the data; the bars use it so server and browser draw the same days. */
  readAt?: string;
  isCustomDomain?: boolean;
  /** URL prefix for custom-domain links. Empty string for proxy-rewritten requests, full internal path for direct access. */
  customDomainRoutePrefix?: string;
  language?: string;
};

function DayDetails({ day, t, levelColor }: { day: UptimeDay; t: TranslationKeys; levelColor: Record<BarLevel, string> }) {
  if (day.level === "nodata") {
    return <div className="text-gray-300">{t.noDataAvailable}</div>;
  }
  return (
    <div className="space-y-1.5">
      {day.uptime !== null ? (
        <div>
          {formatUptime(day.uptime)} {t.uptime}
        </div>
      ) : day.incidents.length === 0 ? (
        <div className="text-gray-300">{t.noDowntimeRecorded}</div>
      ) : null}
      {day.incidents.slice(0, 3).map((incident) => (
        <div key={incident.id} className="flex items-start gap-2">
          <span
            className="mt-1 h-2 w-2 flex-shrink-0 rounded-full"
            style={{
              backgroundColor: levelColor[incident.level] }}
            aria-hidden="true"
          />
          <span className="line-clamp-2">{incident.name}</span>
        </div>
      ))}
      {day.incidents.length > 3 && (
        <div className="text-gray-300">+{day.incidents.length - 3}</div>
      )}
    </div>
  );
}

function dayLabel(day: UptimeDay, t: TranslationKeys, dateFormatter: Intl.DateTimeFormat, utcSuffix: boolean) {
  const detail =
    day.level === "nodata"
      ? t.noDataAvailable
      : day.uptime !== null
        ? `${formatUptime(day.uptime)} ${t.uptime}`
        : day.incidents.length === 0
          ? t.noDowntimeRecorded
          : "";
  const incidents = day.incidents.map((incident) => incident.name).join(", ");
  return [`${dateFormatter.format(day.date)}${utcSuffix ? " (UTC)" : ""}`, detail, incidents].filter(Boolean).join(", ");
}

// Defined at module level so a parent re-render does not remount the bars and drop keyboard focus.
function UptimeBar({
  data,
  utcDays = false,
  t,
  levelColor,
  documentLanguage,
  dateFormatter,
  pageIsUtc,
}: {
  data: UptimeDay[];
  /** Monitored bars are UTC days (stored check aggregates), unlike the page-zone incident history: say so. */
  utcDays?: boolean;
  t: TranslationKeys;
  levelColor: Record<BarLevel, string>;
  documentLanguage: string;
  dateFormatter: Intl.DateTimeFormat;
  pageIsUtc: boolean;
}) {
  const [hoveredDay, setHoveredDay] = useState<number | null>(null);
  // Hover and focus are tracked apart, so moving the pointer away keeps a focused bar's details open.
  const [focusedDay, setFocusedDay] = useState<number | null>(null);
  const shownDay = hoveredDay ?? focusedDay;
  // Roving tabindex: one tab stop per row, arrow keys move between days.
  const [tabStop, setTabStop] = useState(data.length - 1);
  const rowRef = React.useRef<HTMLDivElement>(null);
  const stop = Math.min(tabStop, data.length - 1);
  const rtl = documentLanguage === "ar";

  const onKeyDown = (event: React.KeyboardEvent, index: number) => {
    let next: number;
    if (event.key === "ArrowLeft") next = index + (rtl ? 1 : -1);
    else if (event.key === "ArrowRight") next = index + (rtl ? -1 : 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = data.length - 1;
    else return;
    event.preventDefault();
    next = Math.min(Math.max(next, 0), data.length - 1);
    setTabStop(next);
    (rowRef.current?.children[next] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className="relative">
      <div ref={rowRef} className="flex gap-px sm:gap-[2px] md:gap-1 items-center">
        {data.map((day, index) => (
          <div
            key={index}
            data-date={day.date.toISOString().slice(0, 10)}
            role="img"
            tabIndex={index === stop ? 0 : -1}
            aria-label={dayLabel(day, t, dateFormatter, utcDays && !pageIsUtc)}
            className="h-6 sm:h-8 md:h-10 flex-1 relative cursor-pointer transition-all duration-200 hover:opacity-80 rounded-[1px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400"
            style={{
              backgroundColor: levelColor[day.level],
            }}
            onMouseEnter={() => setHoveredDay(index)}
            onMouseLeave={() => setHoveredDay(null)}
            // Keyboard focus and touch taps open the same details as hover.
            onFocus={() => {
              setTabStop(index);
              setFocusedDay(index);
              // A resting pointer must not keep showing another day once focus moves.
              setHoveredDay(null);
            }}
            onBlur={() => setFocusedDay(null)}
            onClick={() => setFocusedDay(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
          />
        ))}
      </div>

      {/* Tooltip positioned below the bar */}
      {shownDay !== null && (
        <div
          className="absolute mt-2 sm:mt-3 px-3 sm:px-4 py-2 sm:py-3 bg-gray-900 dark:bg-gray-800 text-white rounded-lg shadow-2xl border border-gray-700"
          style={{
            top: "100%",
            // The bars run right to left on an RTL page, so the tooltip follows from the right edge.
            // Kept 140px (half the maximum width) from each edge so the tooltip stays on a 360px screen.
            [documentLanguage === "ar" ? "right" : "left"]: `clamp(140px, ${(shownDay / data.length) * 100}%, calc(100% - 140px))`,
            transform: documentLanguage === "ar" ? "translateX(50%)" : "translateX(-50%)",
            minWidth: "180px",
            maxWidth: "280px",
            width: "auto",
            fontSize: "12px",
            zIndex: 9999,
            pointerEvents: "none",
          }}
        >
          <div
            className="font-semibold mb-2 text-white"
            suppressHydrationWarning
          >
            {dateFormatter.format(data[shownDay].date)}
            {utcDays && !pageIsUtc ? " (UTC)" : ""}
          </div>

          <DayDetails day={data[shownDay]} t={t} levelColor={levelColor} />

          {/* Tooltip arrow */}
          <div className="absolute -top-1.5 left-1/2 transform -translate-x-1/2 w-3 h-3 rotate-45 bg-gray-900 dark:bg-gray-800"></div>
        </div>
      )}
    </div>
  );
}

export function PublicStatusPage({
  statusPage,
  components,
  incidents,
  idOrSubdomain,
  hideBranding = false,
  isPublicView = false,
  isCustomDomain = false,
  customDomainRoutePrefix = "",
  language,
  readAt,
}: PublicStatusPageProps) {
  const [currentPage, setCurrentPage] = useState(1);
  const HISTORY_ROWS_PER_PAGE = 7;

  // Get translations for the configured language
  const activeLanguage = language || statusPage.language || "en";
  // The strings render in the base language (ar-SA reads Arabic); an unknown code renders English.
  const documentLanguage = resolveStatusPageLanguage(activeLanguage);
  const t = getTranslations(activeLanguage);
  const locale = getLocaleForLanguage(activeLanguage);

  const fullDateFormatterUtc = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

  const shortDateFormatterUtc = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

  // force-dynamic page: the first render is when the data was read; kept so paging incidents does not move it.
  const [renderedAt] = useState(() => new Date());
  // The time the data was read: server render and hydration agree on it, so clock-dependent markup matches.
  const now = readAt ? new Date(readAt) : renderedAt;
  // In the page's zone, like the incident times: the viewer's zone would make the server and client text differ.
  const updatedAtLabel = t.lastUpdated.replace(
    "{time}",
    new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: statusPageTimeZone(statusPage.timezone),
      timeZoneName: "short",
    }).format(now).replace(/\s/g, " "), // plain spaces: Node and browser ICU differ on thin spaces
  );

  // A bar's date is its page-zone calendar day carried at UTC midnight, so it is formatted in UTC.
  const uptimeDateFormatter = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

  // Apply custom favicon for client-side navigation
  useStatusPageFavicon(statusPage.faviconLogo);
  useAutoRefresh(isPublicView);
  useDocumentLanguage(activeLanguage, isPublicView);

  // Calculate overall system status from components
  // Every unresolved incident, of any age, is "active"; maintenance never shows worse than Under Maintenance.
  const isUpcomingMaintenance = (i: Incident) =>
    i.status === "scheduled" && !!i.scheduledFor && new Date(i.scheduledFor) > now;
  const activeIncidents = incidents.filter((i) => i.status !== "resolved" && !isUpcomingMaintenance(i));
  const upcomingMaintenance = incidents.filter(isUpcomingMaintenance);
  const openIssueStatuses = activeIncidents
    .filter((i) => i.status !== "scheduled" && !(i.scheduledFor && i.scheduledUntil))
    .flatMap((i) => IMPACT_BANNER_STATUS[i.impact] ?? []);
  // A window in progress shows as maintenance even when its components' monitors have gone quiet.
  if (activeIncidents.some(isMaintenanceIncident)) openIssueStatuses.push("under_maintenance");

  const calculateSystemStatus = () => {
    const statuses = [
      ...components.filter((c) => c.showcase && !c.noRecentData).map((c) => c.status),
      ...openIssueStatuses,
    ];

    if (statuses.includes("major_outage")) return "major_outage";
    if (statuses.includes("partial_outage")) return "partial_outage";
    if (statuses.includes("degraded_performance"))
      return "degraded_performance";
    if (statuses.includes("under_maintenance")) return "under_maintenance";
    // Every showcased component is stale and nothing else is reported: do not claim all is well.
    const showcased = components.filter((c) => c.showcase);
    if (showcased.length > 0 && showcased.every((c) => c.noRecentData)) return "no_recent_data";

    return "operational";
  };

  const systemStatus = calculateSystemStatus();

  // Get custom colors with fallbacks
  const colors = {
    green: statusPage.cssGreens || "#2ecc71",
    yellow: statusPage.cssYellows || "#f1c40f",
    orange: statusPage.cssOranges || "#e67e22",
    blue: statusPage.cssBlues || "#3498db",
    red: statusPage.cssReds || "#e74c3c",
  };

  const branding = resolveBranding(statusPage);
  const brandedPage = branding.page;

  const getSystemStatusDisplay = () => {
    switch (systemStatus) {
      case "operational":
        return {
          icon: CheckCircle2,
          text: t.allSystemsOperational,
          subtext: t.allServicesRunningNormally,
          bgColor: colors.green,
        };
      case "degraded_performance":
        return {
          icon: AlertTriangle,
          text: t.degradedPerformance,
          subtext: t.someServicesExperiencingIssues,
          bgColor: colors.yellow,
        };
      case "partial_outage":
        return {
          icon: AlertCircle,
          text: t.partialOutage,
          subtext: t.someServicesUnavailable,
          bgColor: colors.orange,
        };
      case "major_outage":
        return {
          icon: XCircle,
          text: t.majorOutage,
          subtext: t.servicesCurrentlyUnavailable,
          bgColor: colors.red,
        };
      case "under_maintenance":
        return {
          icon: Wrench,
          text: t.underMaintenance,
          subtext: t.servicesUnderMaintenance,
          bgColor: colors.blue,
        };
      case "no_recent_data":
        return {
          icon: CircleDashed,
          text: t.noRecentData,
          subtext: "",
          bgColor: NO_DATA_COLOR,
        };
      default:
        return {
          icon: CheckCircle2,
          text: t.allSystemsOperational,
          subtext: t.allServicesRunningNormally,
          bgColor: colors.green,
        };
    }
  };

  const getComponentStatusDisplay = (status: ComponentStatus) => {
    switch (status) {
      case "operational":
        return {
          icon: CheckCircle2,
          text: t.operational,
          color: colors.green,
        };
      case "degraded_performance":
        return {
          icon: AlertTriangle,
          text: t.degradedPerformance,
          color: colors.yellow,
        };
      case "partial_outage":
        return {
          icon: AlertCircle,
          text: t.partialOutage,
          color: colors.orange,
        };
      case "major_outage":
        return {
          icon: XCircle,
          text: t.majorOutage,
          color: colors.red,
        };
      case "under_maintenance":
        return {
          icon: Wrench,
          text: t.underMaintenance,
          color: colors.blue,
        };
    }
  };

  const statusDisplay = getSystemStatusDisplay();
  const StatusIcon = statusDisplay.icon;
  // Bright status colours fail 4.5:1 with white text; the banner darkens them slightly instead.
  const banner = bannerColors(statusDisplay.bgColor);
  const noDataColor = branding.noData || NO_DATA_COLOR;
  const levelColor: Record<BarLevel, string> = {
    operational: colors.green,
    minor: colors.yellow,
    critical: colors.red,
    maintenance: colors.blue,
    nodata: noDataColor,
  };
  const levelLabel: Record<BarLevel, string> = {
    operational: t.operational,
    minor: t.legendSomeDowntime,
    critical: t.legendDown,
    maintenance: t.legendMaintenance,
    nodata: t.legendNoData,
  };

  // Filter components to show
  const visibleComponents = components.filter((component) => {
    if (!component.showcase) return false;
    if (component.onlyShowIfDegraded && component.status === "operational")
      return false;
    return true;
  });

  // Monitored components: the checks of their linked monitors. Others: the status updates that affected them.
  const openStatuses = new Set(
    activeIncidents.flatMap((incident) => incident.affectedComponents?.map((affected) => affected.id) ?? []),
  );
  const uptimeFor = (component: Component) =>
    buildUptimeDays({
      now,
      startedAt: component.startDate ?? component.createdAt ?? statusPage.createdAt,
      incidents: incidents.flatMap((incident) => {
        const affected = incident.affectedComponents?.find((entry) => entry.id === component.id);
        return affected ? [{ ...incident, componentStatus: affected.newStatus }] : [];
      }),
      metrics: component.monitored ? (component.dailyMetrics ?? []) : undefined,
      // An open update already times the current status; otherwise it was set by hand.
      currentStatus: component.monitored || openStatuses.has(component.id) ? undefined : component.status,
      // Manual bars use the page's zone, like the past-incidents headings. Monitored bars stay on UTC days:
      // their stored check aggregates (and today's live counts) are UTC days.
      timeZone: component.monitored ? null : statusPage.timezone,
    });

  const uptimeRows = new Map(visibleComponents.map((component) => [component.id, uptimeFor(component)]));
  // Operational always; the rest only when a bar uses them, so the legend explains what is on screen.
  const legendLevels = (["operational", "minor", "critical", "maintenance", "nodata"] as BarLevel[]).filter(
    (level) => level === "operational" || [...uptimeRows.values()].some((row) => row.days.some((day) => day.level === level)),
  );

  const renderIncident = (incident: Incident) => {
  const incidentLinkBase = isPublicView
    ? isCustomDomain
      ? `${customDomainRoutePrefix}/incidents`
      : `/status/${idOrSubdomain}/incidents`
    : `/status-pages/${statusPage.id}/public/incidents`;

  const maintenance = isMaintenanceIncident(incident);
  const severity = incidentSeverityKey(incident);
  const lasted =
    !maintenance && incident.status === "resolved" && incident.createdAt && incident.resolvedAt
      ? t.incidentLasted.replace("{duration}", formatIncidentDuration(locale, incident.createdAt, incident.resolvedAt))
      : null;

  return (
    <Link
      key={incident.id}
      href={`${incidentLinkBase}/${incident.id}`}
      className="group relative flex items-center gap-3 overflow-hidden rounded-xl sp-card bg-white dark:bg-gray-900 sp-border border border-gray-200 dark:border-gray-800 py-3.5 ps-5 pe-3 sm:pe-4 transition-colors duration-150 hover:border-gray-300 hover:bg-gray-50/60 dark:hover:border-gray-700 dark:hover:bg-gray-900/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:ring-offset-2 dark:focus-visible:ring-gray-500 dark:focus-visible:ring-offset-gray-950"
    >
      {/* Severity edge: a pseudo-border, so a branded page's border colour cannot override it. */}
      <span aria-hidden="true" className={`absolute inset-y-0 start-0 w-1 ${INCIDENT_EDGE[severity]}`} />
      <div className="min-w-0 flex-1">
        <h4 dir="auto" className="truncate text-start text-sm font-medium sp-fg text-gray-900 dark:text-gray-100 sm:text-base">
          {incident.name}
        </h4>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:text-sm">
          <span className={`sp-fg ${INCIDENT_LABEL[severity]}`}>
            {maintenance ? t.legendMaintenance : translateIncidentImpact(incident.impact, t)}
          </span>
          <span className="inline-flex items-center gap-1.5 sp-muted text-gray-600 dark:text-gray-300">
            <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${incidentStatusDot(incident.status)}`} />
            {maintenance && incident.status === "monitoring" ? t.underMaintenance : translateIncidentStatus(incident.status, t)}
          </span>
          {maintenance && incident.scheduledFor && incident.scheduledUntil && (
            <span className="inline-flex items-center gap-1.5 sp-muted text-gray-500 dark:text-gray-400">
              <Wrench className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
              {(() => {
                const range = formatMaintenanceWindow(locale, incident.scheduledFor, incident.scheduledUntil, statusPage.timezone);
                return <bdi dir={textDirection(range)}>{range}</bdi>;
              })()}
            </span>
          )}
          {lasted && <span className="sp-muted text-gray-500 dark:text-gray-400">{lasted}</span>}
        </div>
        {incident.latestUpdate && (
          <p dir="auto" className="mt-1.5 line-clamp-2 text-start text-xs sp-muted text-gray-500 dark:text-gray-400 sm:text-sm">
            {incident.latestUpdate.body}
          </p>
        )}
      </div>
      <span
        aria-hidden="true"
        className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full sp-muted sp-border border border-gray-200 text-gray-500 transition-colors group-hover:border-gray-300 group-hover:bg-gray-100 group-hover:text-gray-900 dark:border-gray-700 dark:text-gray-400 dark:group-hover:border-gray-600 dark:group-hover:bg-gray-800 dark:group-hover:text-gray-100"
      >
        <ChevronRight className="h-4 w-4 transition-transform duration-150 group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
      </span>
    </Link>
  );
  };

  return (
    <div
      dir={documentLanguage === "ar" ? "rtl" : "ltr"}
      lang={documentLanguage}
      className="min-h-screen bg-gray-50 dark:bg-gray-950"
      {...brandedPageProps(brandedPage)}
    >
      {brandedPage && <style>{BRANDED_CSS}</style>}
      {/* Header */}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 sm:gap-6">
          <div className="flex-1 min-w-0">
            {statusPage.transactionalLogo && (
              <Image
                src={statusPage.transactionalLogo}
                alt={statusPage.headline || statusPage.name}
                width={200}
                height={64}
                className="h-12 sm:h-16 mb-3 sm:mb-4 object-contain object-left"
                unoptimized
              />
            )}
            <h1 className="break-words text-2xl sm:text-3xl font-bold sp-fg text-gray-900 dark:text-gray-100 tracking-tight">
              {statusPage.headline || statusPage.name}
            </h1>
            {statusPage.pageDescription && (
              <p dir="auto" className="text-start text-sm sm:text-base sp-muted text-gray-600 dark:text-gray-400 mt-1.5 sm:mt-2 max-w-2xl">
                {statusPage.pageDescription}
              </p>
            )}
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 w-full sm:w-auto sm:justify-end">
            <SupportContactButton
              supportUrl={statusPage.supportUrl}
              language={activeLanguage}
            />
            <SubscribeDialog
              components={components.filter((component) => component.showcase)}
              allowIncidentSubscribers={
                statusPage.allowIncidentSubscribers ?? false
              }
              allowPageSubscribers={statusPage.allowPageSubscribers ?? false}
              allowEmailSubscribers={statusPage.allowEmailSubscribers ?? false}
              allowWebhookSubscribers={
                statusPage.allowWebhookSubscribers ?? false
              }
              allowSlackSubscribers={statusPage.allowSlackSubscribers ?? false}
              allowRssFeed={statusPage.allowRssFeed ?? false}
              statusPageId={statusPage.id}
              statusPageName={statusPage.headline || statusPage.name}
              language={language || statusPage.language || "en"}
              trigger={
                <Button
                  variant="outline"
                  className="gap-2 shadow-sm w-full sm:w-auto"
                >
                  <Bell className="h-4 w-4" />
                  {t.subscribe}
                </Button>
              }
            />
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 pb-8 sm:pb-12 space-y-6 sm:space-y-8">
        {/* Current Status Banner */}
        <div
          className="rounded-xl p-4 sm:p-6 shadow-sm"
          style={{ backgroundColor: banner.background }}
        >
          <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap sm:gap-4" style={{ color: banner.text }}>
            <div className="flex items-center justify-center w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-white/25 flex-shrink-0">
              <StatusIcon className="h-5 w-5 sm:h-6 sm:w-6" />
            </div>
            <div className="min-w-0 flex-1 basis-0">
              <h2 className="text-lg sm:text-2xl font-semibold truncate">
                {statusDisplay.text}
              </h2>
              <p className="text-xs sm:text-sm mt-0.5">{statusDisplay.subtext}</p>
            </div>
            <p className="w-full shrink-0 text-xs sm:w-auto sm:self-end" suppressHydrationWarning data-testid="status-updated-at">
              {updatedAtLabel}
            </p>
          </div>
        </div>

        {/* Active incidents and maintenance: every unresolved incident of any age */}
        {activeIncidents.length > 0 && (
          <div className="space-y-3" data-testid="active-incidents">
            <h2 className="text-base sm:text-lg font-semibold sp-fg text-gray-900 dark:text-gray-100">
              {t.activeIncidents}
            </h2>
            <div className="space-y-2">{activeIncidents.map(renderIncident)}</div>
          </div>
        )}

        {upcomingMaintenance.length > 0 && (
          <div className="space-y-3" data-testid="upcoming-maintenance">
            <h2 className="text-base sm:text-lg font-semibold sp-fg text-gray-900 dark:text-gray-100">
              {t.scheduledMaintenance}
            </h2>
            <div className="space-y-2">{upcomingMaintenance.map(renderIncident)}</div>
          </div>
        )}

        {/* Components Section */}
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base sm:text-lg font-semibold sp-fg text-gray-900 dark:text-gray-100">
              {t.systemStatus}
            </h2>
            <span className="text-xs sm:text-sm sp-muted text-gray-500 dark:text-gray-400 text-right flex-shrink-0">
              {t.uptimeOverPast90Days}
            </span>
          </div>

          {visibleComponents.length === 0 ? (
            <div className="sp-card bg-white dark:bg-gray-900 sp-border border dark:border-gray-800 rounded-xl p-12 text-center shadow-sm">
              <div className="inline-flex items-center justify-center w-14 h-14 rounded-full bg-gray-100 dark:bg-gray-800 mb-4">
                <CheckCircle2 className="h-7 w-7 text-gray-400" />
              </div>
              <p className="sp-muted text-gray-500 dark:text-gray-400 font-medium">
                {t.noComponentsConfigured}
              </p>
              <p className="text-sm sp-muted text-gray-400 dark:text-gray-500 mt-1">
                {t.componentsWillAppearHere}
              </p>
            </div>
          ) : (
            <div className="space-y-0 sp-card bg-white dark:bg-gray-900 sp-border border dark:border-gray-800 rounded-xl divide-y dark:divide-gray-800 sp-divide shadow-sm">
              {visibleComponents.map((component) => {
                const componentStatus = component.noRecentData
                  ? { icon: CircleDashed, text: t.noRecentData, color: NO_DATA_COLOR }
                  : getComponentStatusDisplay(component.status);
                const { days: uptimeData, uptime: uptimePercentage } = uptimeRows.get(component.id)!;
                const daysWithData = uptimeData.filter((day) => day.level !== "nodata").length;

                return (
                  <div key={component.id} className="p-3 sm:p-5">
                    <div className="flex items-start justify-between gap-2 mb-3">
                      <div className="flex-1 min-w-0">
                        <h3 className="font-semibold text-sm sm:text-base sp-fg text-gray-900 dark:text-gray-100 truncate">
                          {component.name}
                        </h3>
                        {component.description && (
                          <p className="text-xs sm:text-sm sp-muted text-gray-500 dark:text-gray-400 mt-0.5 line-clamp-1 sm:line-clamp-none">
                            {component.description}
                          </p>
                        )}
                      </div>
                      <div
                        className="flex items-center gap-1.5 text-xs sm:text-sm font-medium flex-shrink-0 whitespace-nowrap pt-0.5"
                      >
                        {/* Coloured icon, theme text: the owner's colour as text is often below 4.5:1. */}
                        {React.createElement(componentStatus.icon, {
                          className: "h-3.5 w-3.5 sm:h-4 sm:w-4",
                          style: { color: componentStatus.color },
                          "aria-hidden": true,
                        })}
                        <span className="sp-fg text-gray-900 dark:text-gray-100">{componentStatus.text}</span>
                      </div>
                    </div>

                    {/* 90-day uptime bar */}
                    <div className="space-y-1.5 sm:space-y-2">
                      <UptimeBar data={uptimeData} utcDays={Boolean(component.monitored)} t={t} levelColor={levelColor} documentLanguage={documentLanguage} dateFormatter={uptimeDateFormatter} pageIsUtc={statusPageTimeZone(statusPage.timezone) === "UTC"} />
                      <div className="flex items-center justify-between text-[10px] sm:text-xs sp-muted text-gray-500 dark:text-gray-400">
                        <span>{t.daysAgo}</span>
                        {/* Time-based uptime moves between the server render and hydration. */}
                        <span className="text-center" suppressHydrationWarning>
                          {uptimePercentage === null
                            ? t.legendNoData
                            : `${formatUptime(uptimePercentage)} ${t.uptime}`}
                          {/* Grey days are left out of the percentage, so say how many days it covers. */}
                          {uptimePercentage !== null && daysWithData < 90 && (
                            <span className="hidden sm:inline">
                              {" ("}
                              {t.daysWithData.replace("{days}", String(daysWithData))}
                              {")"}
                            </span>
                          )}
                        </span>
                        <span>{t.today}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {visibleComponents.length > 0 && (
            <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs sp-muted text-gray-600 dark:text-gray-400" data-testid="uptime-legend">
              {legendLevels.map((level) => (
                <li key={level} className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded-[2px]" style={{ backgroundColor: levelColor[level] }} aria-hidden="true" />
                  {levelLabel[level]}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Past Incidents Section */}
        {(() => {
            // The incident times on this page (detail and maintenance windows) use the page's zone, so the date
            // headings must use it too: the viewer's clock would move a 21:16 UTC incident to the next day.
            // That day held as a UTC midnight, so stepping whole days never drifts across a DST change.
            const today = new Date(`${pageDayKey(now, statusPage.timezone)}T00:00:00Z`);
            const dayAt = (i: number) => new Date(today.getTime() - i * 86_400_000);
            const dayKey = (d: Date) => d.toISOString().slice(0, 10);
            // Group incidents by date
            const incidentsByDate = new Map<string, Incident[]>();
            // Unresolved incidents are listed above, not here.
            const oldestKey = dayKey(dayAt(89));
            incidents.filter((i) => i.status === "resolved").forEach((incident) => {
              if (incident.createdAt) {
                // An incident opened before the 90 days but resolved inside them is listed on the day it was resolved.
                // Maintenance is announced ahead: it belongs to the day it began, or the day it was cancelled before that.
                const { scheduledFor, resolvedAt } = incident;
                const began = scheduledFor ? (resolvedAt && new Date(resolvedAt) < new Date(scheduledFor) ? resolvedAt : scheduledFor) : incident.createdAt;
                const openedKey = pageDayKey(new Date(began), statusPage.timezone);
                const dateKey = openedKey < oldestKey && incident.resolvedAt ? pageDayKey(new Date(incident.resolvedAt), statusPage.timezone) : openedKey;
                if (!incidentsByDate.has(dateKey)) {
                  incidentsByDate.set(dateKey, []);
                }
                incidentsByDate.get(dateKey)!.push(incident);
              }
            });

            // Up to 90 days, but never earlier than the page itself or an older outage added later: a new page has no
            // empty history.
            const firstDay = statusPage.createdAt ? [pageDayKey(new Date(statusPage.createdAt), statusPage.timezone), ...incidentsByDate.keys()].sort()[0]! : null;
            const pageAgeDays = firstDay ? (today.getTime() - Date.parse(`${firstDay}T00:00:00Z`)) / 86_400_000 + 1 : 90;
            const allDays = [];
            for (let i = 0; i < Math.min(90, Math.max(1, pageAgeDays)); i++) {
              const date = dayAt(i);
              const dateKey = dayKey(date);
              const dayIncidents = incidentsByDate.get(dateKey) || [];
              // Today with nothing resolved yet but an open incident above: no empty heading.
              if (i === 0 && dayIncidents.length === 0 && activeIncidents.length > 0) continue;
              allDays.push({ date, key: dateKey, isToday: i === 0, incidents: dayIncidents });
            }

            // Calculate pagination
            // Collapse before paging, so a quiet stretch is one row and each page still holds several rows.
            const historyRows = collapseQuietDays(allDays);
            const totalPages = Math.ceil(historyRows.length / HISTORY_ROWS_PER_PAGE);
            // A refresh can shorten the history; never stay on a page past the end.
            const page = Math.min(currentPage, Math.max(1, totalPages));
            const startIndex = (page - 1) * HISTORY_ROWS_PER_PAGE;
            const endIndex = startIndex + HISTORY_ROWS_PER_PAGE;
            const paginatedRows = historyRows.slice(startIndex, endIndex);

            // A page created today with only an open incident has no history yet: leave the section out.
            if (historyRows.length === 0) {
              return hideBranding ? null : (
                <StatusPageBranding poweredByLabel={t.poweredBy} className="sp-muted w-full pt-6" />
              );
            }

            return (
              <div className="space-y-6">
                <h2 className="text-lg sm:text-xl font-bold sp-fg text-gray-900 dark:text-gray-100 tracking-tight">
                  {t.pastIncidents}
                </h2>
                <div className="space-y-6">
                  {paginatedRows.map((row) => row.quiet ? (
                    <div
                      key={row.key}
                      className="pb-5 sp-border border-b dark:border-gray-800 last:border-b-0"
                    >
                      <h3 className="text-sm sm:text-base font-semibold sp-muted text-gray-500 dark:text-gray-400">
                        {row.days.length === 1
                          ? fullDateFormatterUtc.format(row.days[0].date)
                          : shortDateFormatterUtc
                              .formatRange(row.days[row.days.length - 1].date, row.days[0].date)
                              .replace(/\s/g, " ")}
                      </h3>
                      <p className="mt-1 sp-muted text-gray-500 dark:text-gray-400 text-sm">{t.noIncidentsReported}.</p>
                    </div>
                  ) : (({ date, key, isToday, incidents: dayIncidents }) => (
                    <div
                      key={key}
                      className="pb-5 sp-border border-b dark:border-gray-800 last:border-b-0"
                    >
                      <h3 className="text-sm sm:text-base font-semibold sp-fg text-gray-900 dark:text-gray-100 mb-3">
                        {fullDateFormatterUtc.format(date)}
                      </h3>

                      {dayIncidents.length === 0 ? (
                        <p className="sp-muted text-gray-500 dark:text-gray-400 text-sm">
                          {isToday ? t.noIncidentsReportedToday : `${t.noIncidentsReported}.`}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {dayIncidents.map(renderIncident)}
                        </div>
                      )}
                    </div>
                  ))(row.day))}
                </div>

                {/* Pagination with footer */}
                <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-6">
                  {totalPages > 1 ? (
                    <>
                      <div className="hidden sm:block flex-1"></div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() =>
                            setCurrentPage(Math.max(1, page - 1))
                          }
                          disabled={page === 1}
                          className="p-2 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 border dark:border-gray-700 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                          aria-label={t.previousPage}
                        >
                          <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
                        </button>

                        <span className="px-3 py-1 text-sm sp-muted text-gray-600 dark:text-gray-400">
                          {page} / {totalPages}
                        </span>

                        <button
                          onClick={() =>
                            setCurrentPage(Math.min(totalPages, page + 1))
                          }
                          disabled={page === totalPages}
                          className="p-2 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 border dark:border-gray-700 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                          aria-label={t.nextPage}
                        >
                          <ChevronRight className="h-4 w-4 rtl:rotate-180" />
                        </button>
                      </div>
                      {!hideBranding && (
                        <StatusPageBranding
                          poweredByLabel={t.poweredBy}
                          className="sp-muted sm:flex-1 justify-center sm:justify-end"
                        />
                      )}
                    </>
                  ) : (
                    <>
                      {!hideBranding && (
                        <StatusPageBranding
                          poweredByLabel={t.poweredBy}
                          className="sp-muted w-full"
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })()}
      </div>
    </div>
  );
}
