"use client";

import React, { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { Spinner } from "@/components/ui/spinner";
import { Skeleton } from "@/components/ui/skeleton";
import { NewIncidentAction } from "@/components/sre/incidents/new-incident-action";
import { CheckNowButton } from "@/components/monitors/check-now-button";
import { OpenIncidentLink } from "@/components/monitors/open-incident-link";
import type { OpenMonitorIncident } from "@/lib/sre/incident-resources";
import { MonitorMaintenanceBar, maintenanceEndLabel } from "@/components/maintenance/maintenance-windows-panel";
import { useMaintenanceWindows, type MaintenanceWindowItem } from "@/hooks/use-maintenance-windows";
import { Button, buttonVariants } from "@/components/ui/button";
import { deleteMonitor } from "@/actions/delete-monitor";
import {
  ChevronLeft,
  Activity,
  CheckCircle,
  Clock,
  ClockAlert,
  CalendarIcon,
  Trash2,
  Edit3,
  Play,
  Pause,
  Zap,
  TrendingUp,
  XCircle,
  AlertCircle,
  Wrench,
  X,
  Shield,
  Bell,
  BellOff,
  FolderOpen,
  Copy,
  ChartNoAxesCombined,
  CalendarClock,
  Terminal,
  Timer,
  BrainCircuit,
  Coins,
  ArrowRightLeft,
  Bot,
  ListChecks,
  TriangleAlert,
} from "lucide-react";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { ReportViewer } from "@/components/shared/report-viewer";
import { AIMonitorAnalyzeButton } from "@/components/monitors/ai-monitor-analyze-button";
import { McpToolsButton } from "@/components/monitors/mcp-tools-panel";
import { DetailPopoverHeader, DetailStat } from "@/components/shared/detail-popover";
import { typeText } from "@/lib/type-tones";

import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { displayMonitorType, monitorStatuses, monitorTypes } from "@/components/monitors/data";
import { Monitor } from "./schema";
import {
  format,
  parseISO,
  startOfDay,
} from "date-fns";
import { formatTimestamp } from "@/lib/date-utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar as CalendarComponent } from "@/components/ui/calendar";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { toast } from "sonner";
import { useRouter, useSearchParams } from "next/navigation";
import { ResponseTimeBarChart } from "@/components/monitors/response-time-line-chart";
import { PanelState } from "@/components/monitors/panel-state";
import { AvailabilityBarChart, formatPointTime, type AvailabilityPoint } from "./AvailabilityBarChart";
import { MONITOR_RANGES, MonitorRangeSwitch, parseMonitorRange } from "./monitor-range-switch";
import { LocationFilterDropdown } from "./location-filter-dropdown";
import {
  MonitorStatus as DBMoniotorStatusType,
  MonitorResultStatus as DBMonitorResultStatusType,
  MonitorResultDetails as DBMonitorResultDetailsType,
} from "@/db/schema";
import { NavUser } from "@/components/nav-user";
import Link from "next/link";
import { SupercheckLogo } from "@/components/logo/supercheck-logo";
import { Home } from "lucide-react";
import { maskUrlPassword } from "@/lib/mask-url-password";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { TableMessageRow } from "@/components/ui/table";
import { TableBadge } from "@/components/ui/table-badge";
import {
  isMonitoringLocation,
  buildLocationMetadataMap,
  getLocationDisplayMetadata,
} from "@/lib/location-service";
import type { MonitoringLocation } from "@/lib/location-service";
import { resolveMonitorDetailStatus } from "@/lib/monitor-detail-status";
import { formatResponseTime } from "@/lib/format-response-time";
import {
  useMonitorStats,
  useMonitorResults,
  useMonitorPermissions,
  useMonitorHistory,
  type MonitorHistoryRange,
  MONITOR_HISTORY_KEY,
  MONITOR_RESULTS_KEY,
  MONITOR_STATS_KEY,
} from "@/hooks/use-monitor-details";
import { useHydrated } from "@/hooks/use-hydrated";
import { useQueryClient } from "@tanstack/react-query";
import { formatUptime, invalidateMonitorCaches, invalidateDeletedMonitorCaches } from "./monitor-actions";
import { useLocationMetadata } from "@/hooks/use-locations";
import { HeartbeatPingUrlPanel } from "./heartbeat-ping-url-panel";
import { InfoPopover } from "@/components/ui/info-popover";
import { HeartbeatPingHistory, heartbeatResultKind } from "./heartbeat-ping-history";
import { HeartbeatStateBadge } from "./heartbeat-state-badge";
import { missingChecksText } from "./missing-checks-hint";
import { useFitPanelRows } from "./use-fit-panel-rows";
import { formatCheckedAgo, formatSince, formatSpan } from "./monitor-detail-format";
import { formatHeartbeatMinutes, formatPingAgo, formatPingDue, formatStampInZone, formatRunningFor, formatRunDuration } from "./heartbeat-format";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { rawCutoff } from "@/lib/raw-cutoff";
import { MonitorTagList } from "./monitor-tags-field";
import { MonitorWhenItFails } from "./monitor-when-it-fails";
import { ACTION_ICON } from "@/lib/action-icons";

export interface MonitorResultItem {
  id: string;
  monitorId: string;
  checkedAt: string | Date;
  status: DBMonitorResultStatusType;
  responseTimeMs?: number | null;
  details?: DBMonitorResultDetailsType | null;
  isUp: boolean;
  isStatusChange: boolean;
  /** Checked inside a maintenance window: muted and left out of uptime. */
  inMaintenance?: boolean;
  /** One check cycle's results (one per location) share it. */
  executionGroupId?: string | null;
  testExecutionId?: string | null;
  testReportS3Url?: string | null;
  location?: MonitoringLocation | string | null;
}

export type MonitorWithResults = Monitor & {
  recentResults?: MonitorResultItem[];
  /** Days of raw check results the organization keeps; undefined when unknown. `onPlan` is false when billing is off. */
  resultRetention?: { days: number; onPlan: boolean };
  /** Open incidents of this monitor, most severe first; null when the person may not view incidents. */
  openIncidents?: OpenMonitorIncident[] | null;
};

interface MonitorDetailClientProps {
  monitor: MonitorWithResults;
  isNotificationView?: boolean;
  /** Execution id of a check whose report is open from the start. */
  openReportOf?: string | null;
}

/** string, Date or epoch ms to a Date; null when it is none of those or not a valid date. */
export const toValidDate = (input: unknown): Date | null => {
  const date = typeof input === "string" ? parseISO(input) : input instanceof Date ? input : typeof input === "number" ? new Date(input) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};

/** Compact "5m ago"; "—" when the value is missing or invalid. */
const formatDateTime = (dateTimeInput?: unknown): string => {
  const date = toValidDate(dateTimeInput);
  return date ? formatPingAgo(date) : "—";
};

// Simple status icon component to replace the bar chart
const SimpleStatusIcon = ({ isUp }: { isUp: boolean }) => {
  return isUp ? (
    <CheckCircle className="h-4 w-4 text-success" />
  ) : (
    <XCircle className="h-4 w-4 text-failure" />
  );
};

// Status icon for header
const StatusHeaderIcon = ({ status }: { status: string }) => {
  switch (status) {
    case "up":
      return <CheckCircle className="h-4 w-4 text-success" />;
    case "down":
      return <XCircle className="h-4 w-4 text-failure" />;
    case "paused":
      return <Pause className="h-4 w-4 text-muted-foreground" />;
    default:
      return <AlertCircle className="h-4 w-4 text-warning" />;
  }
};

const naToNull = (value: string) => (value === "N/A" ? null : value);

function MetricGroup({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="@container rounded-lg border bg-card px-4 py-3 shadow-sm">
      <p className="mb-2 text-xs font-medium text-muted-foreground">{title}</p>
      {/* Four stats wrap to 2×2 in a narrow card (phones, three-column rows) so values stay readable. */}
      <div className="grid auto-cols-fr grid-flow-col gap-3 has-[>:nth-child(4)]:grid-flow-row has-[>:nth-child(4)]:grid-cols-2 @md:has-[>:nth-child(4)]:grid-flow-col @md:has-[>:nth-child(4)]:grid-cols-none">{children}</div>
    </div>
  );
}

/** Fills the height of its grid row without adding to it, so the rows that fit can be measured without feedback. */
function FitPanel({ fit, minHeight, className = "", children }: { fit: boolean; minHeight: string; className?: string; children: React.ReactNode }) {
  if (!fit) return <>{children}</>;
  return (
    <div className={`relative ${minHeight} ${className}`}>
      <div className="lg:absolute lg:inset-0">{children}</div>
    </div>
  );
}

function MetricStat({
  icon,
  label,
  value,
  testId,
  valueTestId,
  tooltip,
  hint,
  loading,
}: {
  icon: React.ReactNode;
  label: string;
  value: string | null;
  /** Small muted line under the value ("for 3d 4h"). */
  hint?: string;
  testId?: string;
  /** On the value alone, for assertions on its exact text. */
  valueTestId?: string;
  /** Full text on hover or focus; replaces the native title. */
  tooltip?: React.ReactNode;
  /** Shows a placeholder bar instead of "—" while the value is on its way. */
  loading?: boolean;
}) {
  const text = value ?? (loading ? <Skeleton className="inline-block h-5 w-16 align-middle" role="status" aria-label="Loading" /> : <span className="text-muted-foreground">—</span>);
  return (
    <div className="min-w-0" data-testid={testId} title={tooltip ? undefined : value ?? undefined}>
      <div className="flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground" data-metric-label="">
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-1 truncate text-xl font-semibold" data-metric-value="" data-testid={valueTestId}>
        {tooltip ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{text}</span>
            </TooltipTrigger>
            <TooltipContent>{tooltip}</TooltipContent>
          </Tooltip>
        ) : (
          text
        )}
      </div>
      {hint !== undefined && <div className="min-h-4 truncate text-xs text-muted-foreground" data-testid={valueTestId ? `${valueTestId}-hint` : undefined}>{hint}</div>}
    </div>
  );
}

/** A small icon with a keyboard-reachable tooltip, for the alert indicators in the header. */
function IconHint({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} role="img" aria-label={label} className="inline-flex rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** "In maintenance until …" under the name; same query as the Schedule maintenance bar, so the actions stay on one line. */
function MaintenanceStatus({ monitorId }: { monitorId: string }) {
  const { data: activeWindows } = useMaintenanceWindows({ monitorId, state: "active" });
  const hydrated = useHydrated();
  // Alerts stay muted until the last of the overlapping windows ends.
  const until = activeWindows?.reduce<MaintenanceWindowItem | undefined>(
    (latest, window) => (!latest || (window.occurrenceEndsAt ?? "") > (latest.occurrenceEndsAt ?? "") ? window : latest),
    undefined,
  );
  if (!hydrated || !until) return null;
  return (
    <TableBadge tone="purple" compact className="shrink-0 gap-1" role="status" data-testid="monitor-maintenance-status">
      <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
      In maintenance until{" "}
      {until.occurrenceEndsAt ? maintenanceEndLabel(new Date(until.occurrenceEndsAt), until.timezone) : "-"}
    </TableBadge>
  );
}

type AiResultDetails = NonNullable<DBMonitorResultDetailsType["ai"]>;

/** AI endpoint numbers of one check, or undefined for a result without them. */
const aiDetails = (result?: { details?: DBMonitorResultDetailsType | null } | null): AiResultDetails | undefined => {
  const ai = result?.details?.ai;
  return ai && typeof ai === "object" ? ai : undefined;
};

const formatTokens = (ai?: AiResultDetails) =>
  typeof ai?.totalTokens === "number" ? ai.totalTokens.toLocaleString("en-US") : "N/A";

/** A different model than the one asked for is worth a glance (a provider fallback); a dated snapshot of it ("gpt-4o-2024-08-06") or of an alias ("claude-3-5-sonnet-latest") is the same model. */
export function sameModel(requested: string, served: string): boolean {
  const r = requested.toLowerCase().replace(/-latest$/, "");
  const s = served.toLowerCase();
  return s === r || (s.startsWith(`${r}-`) && /^-\d{4}-?\d{2}-?\d{2}$/.test(s.slice(r.length)));
}

/** AI endpoint details of the latest check in a popover, like the MCP Tools button, so the header keeps the standard three groups. */
function AiEndpointButton({ requestedModel, latest, pending }: { requestedModel?: string; latest?: AiResultDetails; pending: boolean }) {
  const served = latest?.servedModel ?? null;
  const modelMismatch = Boolean(served && requestedModel && !sameModel(requestedModel, served));
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5" data-testid="ai-endpoint-button">
          <BrainCircuit className={`h-4 w-4 ${typeText("monitor", "ai_endpoint")}`} aria-hidden />
          AI details
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(28rem,calc(100vw-2rem))] p-0" aria-label="AI endpoint details" data-testid="ai-endpoint-panel">
        <DetailPopoverHeader
          icon={BrainCircuit}
          iconClass={typeText("monitor", "ai_endpoint")}
          title="AI endpoint"
          meta={pending ? "Shown after the first check." : "From the latest check."}
        />
        <div className="space-y-3 p-3">
          <div className="grid grid-cols-2 gap-3 rounded-md border bg-muted/30 p-3 sm:grid-cols-[1fr_1fr_1.4fr]">
            <DetailStat icon={Zap} iconClass="text-automate" label="First token" testId="ai-stat-first-token"
              value={typeof latest?.firstTokenMs === "number" ? formatResponseTime(latest.firstTokenMs) : null} />
            <DetailStat icon={Coins} iconClass="text-ai" label="Tokens per call" testId="ai-stat-tokens" value={naToNull(formatTokens(latest))} />
            <DetailStat icon={ArrowRightLeft} iconClass="text-muted-foreground" label="Prompt / completion" testId="ai-stat-token-split"
              value={typeof latest?.promptTokens === "number" && typeof latest?.completionTokens === "number"
                ? `${latest.promptTokens.toLocaleString("en-US")} / ${latest.completionTokens.toLocaleString("en-US")}`
                : null} />
          </div>
          <div className="grid grid-cols-1 gap-3 rounded-md border bg-muted/30 p-3 sm:grid-cols-2">
            <DetailStat icon={BrainCircuit} iconClass={typeText("monitor", "ai_endpoint")} label="Requested model" testId="ai-stat-requested-model" value={requestedModel || null} />
            <DetailStat
              icon={!served ? Bot : modelMismatch ? AlertCircle : CheckCircle}
              iconClass={!served ? "text-muted-foreground" : modelMismatch ? "text-warning" : "text-success"}
              label={modelMismatch ? "Served model (differs)" : "Served model"}
              valueClass={modelMismatch ? "text-warning" : undefined}
              testId="ai-stat-served-model"
              value={served}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const reportViewUrl = (executionId: string) => `/api/test-results/${executionId}/report/index.html?forceIframe=true`;

export function MonitorDetailClient({
  monitor: initialMonitor,
  isNotificationView = false,
  openReportOf = null,
}: MonitorDetailClientProps) {
  const router = useRouter();
  const queryClient = useQueryClient();



  const [monitor, setMonitor] = useState<MonitorWithResults>(initialMonitor);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedDate, setSelectedDate] = useState<Date | undefined>(undefined);
  const [isCalendarOpen, setIsCalendarOpen] = useState(false);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(Boolean(openReportOf));
  const [hasHydrated, setHasHydrated] = useState(false);
  const [selectedReportUrl, setSelectedReportUrl] = useState<string | null>(
    openReportOf && reportViewUrl(openReportOf)
  );
  const [selectedLocation, setSelectedLocation] = useState<"all" | string>(
    "all"
  );
  // The results table pages to the rows that fit its panel on desktop (10 on mobile and in the notification view).
  const [fitRows, setFitRows] = useState(10);
  const resultsPerPage = fitRows;
  const fitResults = !isNotificationView;
  const resultsPanelRef = useFitPanelRows(fitResults ? setFitRows : undefined, '[data-testid="monitor-result-row"]');

  const isHeartbeatMonitor = initialMonitor.type === "heartbeat";
  // From the address, not a server prop: going back can reuse a page rendered for an earlier range.
  const searchParams = useSearchParams();
  const [range, setRange] = useState<MonitorHistoryRange>(() => parseMonitorRange(searchParams.get("range")));
  // The URL keeps the range for reload and sharing; replaceState skips a server render.
  const changeRange = useCallback((next: MonitorHistoryRange) => {
    setRange(next);
    const url = new URL(window.location.href);
    if (next === "24h") url.searchParams.delete("range");
    else url.searchParams.set("range", next);
    // null, not history.state: Next.js skips its own sync when it sees its markers, and its next refresh would restore the old range.
    window.history.replaceState(null, "", url);
  }, []);

  // React Query hooks for data fetching with caching. A heartbeat keeps the 24h/30d stats and its latest pings;
  // other monitors read the selected range's buckets and totals.
  const { stats: monitorStats } = useMonitorStats(isHeartbeatMonitor ? monitor.id : "", selectedLocation);
  const {
    history,
    isLoading: historyLoading,
    isPlaceholderData: historyStale,
    error: historyError,
    refetch: refetchHistory,
  } = useMonitorHistory(monitor.id, range, selectedLocation, !isHeartbeatMonitor && !isNotificationView);
  const {
    results: paginatedTableResults,
    pagination: paginationMeta,
    isFetching: isLoadingResults,
    isPlaceholderData: isPlaceholderResults,
    error: resultsError,
    refetch: refetchResults,
  } = useMonitorResults(monitor.id, {
    page: currentPage,
    limit: resultsPerPage,
    date: selectedDate,
    location: selectedLocation,
    failuresOnly,
  });
  const {
    canEdit: canEditMonitor,
    canDelete: canDeleteMonitor,
    isLoading: permissionsLoading,
  } = useMonitorPermissions(monitor.id);
  const permissionsReady = hasHydrated && !permissionsLoading;
  // Pause/resume hits the update endpoint, so it needs the same permission as editing (as in the list row)
  const canToggleMonitor = canEditMonitor;

  // Dynamic location metadata
  const { locations: dynamicLocations } = useLocationMetadata();
  const dynamicMetadataMap = React.useMemo(() => {
    if (dynamicLocations.length > 0) {
      return buildLocationMetadataMap(dynamicLocations);
    }
    return {};
  }, [dynamicLocations]);

  const getMetadataForLocation = React.useCallback(
    (code: string) => {
      return getLocationDisplayMetadata(code, dynamicMetadataMap);
    },
    [dynamicMetadataMap]
  );



  // Copy to clipboard handler
  const handleCopy = useCallback((text: string, label: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        toast.success(`${label} copied to clipboard`);
      })
      .catch(() => {
        toast.error(`Failed to copy ${label}`);
      });
  }, []);

  useEffect(() => {
    setHasHydrated(true);
  }, []);

  // Sync monitor state when props change
  useEffect(() => {
    if (
      initialMonitor &&
      initialMonitor.recentResults &&
      !Array.isArray(initialMonitor.recentResults)
    ) {
      setMonitor({ ...initialMonitor, recentResults: [] });
    } else {
      setMonitor(initialMonitor);
    }
  }, [initialMonitor]);

  // Configured locations first, so a location with no result in the latest 100 checks can still be picked,
  // plus any location seen in the chart or paginated data (a removed location may still have history).
  const configuredLocationList = (monitor.config?.locationConfig as { locations?: unknown } | undefined)?.locations;
  const configuredLocations = Array.isArray(configuredLocationList) ? configuredLocationList : undefined;
  const availableLocations = useMemo(() => {
    const locationSet = new Set<string>();
    configuredLocations?.forEach((location) => {
      if (isMonitoringLocation(location)) locationSet.add(location as MonitoringLocation);
    });
    if (monitor.recentResults && monitor.recentResults.length > 0) {
      monitor.recentResults.forEach((result) => {
        if (result.location && isMonitoringLocation(result.location)) {
          locationSet.add(result.location as MonitoringLocation);
        }
      });
    }
    if (paginatedTableResults && paginatedTableResults.length > 0) {
      paginatedTableResults.forEach((result) => {
        if (result.location && isMonitoringLocation(result.location)) {
          locationSet.add(result.location as MonitoringLocation);
        }
      });
    }
    return Array.from(locationSet).sort((a, b) => a.localeCompare(b));
  }, [configuredLocations, monitor.recentResults, paginatedTableResults]);

  // Reset location filter if selected location is no longer available. A filtered page (failures only or one
  // day) can lack the selected location's rows without the location being gone, so only an unfiltered page counts.
  useEffect(() => {
    if (
      !failuresOnly &&
      !selectedDate &&
      selectedLocation !== "all" &&
      availableLocations.length > 0 &&
      !availableLocations.includes(selectedLocation)
    ) {
      setSelectedLocation("all");
    }
  }, [availableLocations, selectedLocation, failuresOnly, selectedDate]);

  const handleDelete = async () => {
    if (!canDeleteMonitor) {
      toast.error("Insufficient permissions to delete monitors");
      setShowDeleteDialog(false);
      return;
    }

    setIsDeleting(true);
    try {
      // Use the server action to delete the monitor
      const result = await deleteMonitor(monitor.id);

      if (!result?.success) {
        throw new Error(result?.error || "Failed to delete monitor");
      }

      toast.success(`Monitor "${monitor.name}" deleted successfully.`);

      // Refresh the list; the deleted monitor's own queries would only 404 if refetched
      invalidateDeletedMonitorCaches(queryClient, monitor.id);

      router.push("/monitors");
      router.refresh();
    } catch (error) {
      console.error("Error deleting monitor:", error);
      toast.error((error as Error).message || "Could not delete monitor.");
    } finally {
      setIsDeleting(false);
      setShowDeleteDialog(false);
    }
  };

  const handleToggleStatus = async () => {
    if (!canToggleMonitor) {
      toast.error("Insufficient permissions to control monitors");
      return;
    }

    const newStatus: DBMoniotorStatusType =
      monitor.status === "paused" ? "pending" : "paused";

    try {
      const response = await fetch(`/api/monitors/${monitor.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: newStatus }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || `Failed to update monitor status.`);
      }

      const updatedMonitor = await response.json();

      // Update local state immediately for a responsive UI
      setMonitor((prev) => ({ ...prev, ...updatedMonitor, status: newStatus }));
      toast.success(
        `Monitor successfully ${newStatus === "paused" ? "paused" : "resumed"}.`
      );

      // Invalidate Monitors cache to ensure fresh data on monitors list
      invalidateMonitorCaches(queryClient, monitor.id);

      // Refresh server-side props to get the latest data
      router.refresh();
    } catch (error) {
      console.error("Error toggling monitor status:", error);
      toast.error(
        (error as Error).message || "Could not update monitor status."
      );
    }
  };

  // Removed unused handleToggleAlerts function

  // Note: Filtering is now handled server-side in the paginated API

  const responseTimeData = useMemo(() => {
    if (!monitor.recentResults || monitor.recentResults.length === 0) {
      return [];
    }

    // Filter by location if selected
    const filteredResults =
      selectedLocation === "all"
        ? monitor.recentResults
        : monitor.recentResults.filter((r) => r.location === selectedLocation);

    // Labels need the day once the points span more than a day (a daily heartbeat always runs at the same time).
    const times = filteredResults.map((r) => new Date(r.checkedAt).getTime());
    const nameFormat = Math.max(...times) - Math.min(...times) > 24 * 3_600_000 ? "MMM d" : "h:mm a";
    const chartData = filteredResults
      .map((r) => {
        const date =
          typeof r.checkedAt === "string" ? parseISO(r.checkedAt) : r.checkedAt;
        const locationCode = r.location;
        const metadata =
          locationCode && isMonitoringLocation(locationCode)
            ? getMetadataForLocation(locationCode)
            : undefined;

        return {
          name: format(date, nameFormat),
          time: r.responseTimeMs ?? null, // null leaves a gap for failed checks instead of plotting 0 ms
          firstToken: typeof aiDetails(r)?.firstTokenMs === "number" ? Math.round(aiDetails(r)!.firstTokenMs as number) : null,
          fullDate: format(date, "MMM d, h:mm a"), // Keep full date for tooltips
          isUp: r.isUp, // Keep status for conditional styling
          status: r.status,
          locationCode: r.location ?? null,
          locationName: metadata?.name ?? null,
          locationFlag: metadata?.flag ?? null,
        };
      })
      .reverse(); // Show chronologically (oldest first)

    return chartData;
  }, [monitor.recentResults, selectedLocation, getMetadataForLocation]);
  // Heartbeat uptime cards (other monitors show the selected range's totals).
  const calculatedMetrics = useMemo(() => {
    const show = (value: number | null | undefined) => (value != null ? formatUptime(value) : "N/A");
    return {
      uptime24h: show(monitorStats?.period24h.uptimePercentage),
      uptime30d: show(monitorStats?.period30d.uptimePercentage),
    };
  }, [monitorStats]);

  // Get latest result filtered by selected location
  const filteredLatestResults =
    monitor.recentResults && monitor.recentResults.length > 0
      ? selectedLocation === "all"
        ? monitor.recentResults
        : monitor.recentResults.filter((r) => r.location === selectedLocation)
      : [];

  const latestResult =
    filteredLatestResults.length > 0 ? filteredLatestResults[0] : null;

  const currentActualStatus = resolveMonitorDetailStatus(
    monitor.status,
    monitor.recentResults,
    selectedLocation
  );

  const statusInfo = monitorStatuses.find(
    (s) => s.value === currentActualStatus
  );
  const monitorTypeInfo = monitorTypes.find((t) => t.value === displayMonitorType(monitor));

  // Several locations run one check per cycle: the newest row is only the region that finished last, so the
  // "Current" time averages the latest cycle's up results (one per location). A single location, a location
  // filter, or a row without a cycle keeps showing that check's own time.
  const latestCycleResults = (() => {
    if (selectedLocation !== "all" || !latestResult?.executionGroupId) return null;
    // Rows come newest first, so a location's retried check replaces its earlier attempt.
    const byLocation = new Map<string, MonitorResultItem>();
    for (const result of filteredLatestResults) {
      if (result.executionGroupId !== latestResult.executionGroupId) continue;
      const key = result.location ?? "";
      if (!byLocation.has(key)) byLocation.set(key, result);
    }
    // Several locations ran this cycle, whether picked explicitly or inherited from the defaults.
    return byLocation.size > 1 ? [...byLocation.values()] : null;
  })();
  const upCycleResults = latestCycleResults?.filter(
    (result) => result.isUp && typeof result.responseTimeMs === "number"
  ) ?? [];
  const currentResponseTimeMs = latestCycleResults
    ? upCycleResults.length > 0
      ? upCycleResults.reduce((sum, result) => sum + (result.responseTimeMs as number), 0) / upCycleResults.length
      : null
    : latestResult?.responseTimeMs ?? null;
  const currentResponseTime =
    currentResponseTimeMs != null ? formatResponseTime(currentResponseTimeMs) : "N/A";
  const respTimeHint =
    latestCycleResults && upCycleResults.length > 0
      ? `avg of ${upCycleResults.length} ${upCycleResults.length === 1 ? "location" : "locations"}`
      : undefined;
  const respTimeTooltip = latestCycleResults ? (
    <div className="space-y-0.5">
      {latestCycleResults.map((result) => (
        <div key={result.id} className="flex items-center justify-between gap-4">
          <span>{getMetadataForLocation(result.location ?? "").name}</span>
          <span className="font-medium">
            {result.isUp
              ? typeof result.responseTimeMs === "number"
                ? formatResponseTime(result.responseTimeMs)
                : "—"
              : "Down"}
          </span>
        </div>
      ))}
    </div>
  ) : undefined;

  // Heartbeat: the job pings us, so the stats are about pings, not checks (spec 4.6)
  const heartbeat = monitor.type === "heartbeat" ? monitor.heartbeat : undefined;
  const isHeartbeat = monitor.type === "heartbeat";
  // Relative ping times ("8h ago", "in 52m") tick every 30 s while a heartbeat is open.
  const [clockNow, setClockNow] = useState(() => Date.now());
  // The server's clock is seconds behind the browser's at hydration, so clock-based text waits for it (#418).
  const hydrated = useHydrated();
  const hasRunDurations = responseTimeData.some((d) => d.time !== null);
  // Duration exists only once the job calls /start (Healthchecks.io and Cronitor work the same way); until then the stat and column stay hidden.
  // The notification view has no summary, so a history page with durations counts too; once seen it stays, so paging never toggles the column.
  const sawPageDuration = useRef(false);
  if (paginatedTableResults.some((r) => typeof r.responseTimeMs === "number")) sawPageDuration.current = true;
  const tracksRunDuration = Boolean(heartbeat?.lastStartAt) || hasRunDurations || sawPageDuration.current;
  // The latest run only: a ping without /start has no duration, and an older run's must not stand in for it. A missed run never ran, so it is skipped.
  const lastRun = monitor.recentResults?.find((r) => heartbeatResultKind(r).kind !== "missed");
  const lastRunDuration = formatRunDuration(lastRun?.responseTimeMs);
  // A /start newer than the last ping means the job is running, but only within one interval + grace (the sweep's rule); an older one is a crashed or abandoned run.
  const startedAt = heartbeat?.lastStartAt ? new Date(heartbeat.lastStartAt) : null;
  const runningSince =
    hydrated && startedAt && heartbeat?.state !== "paused" &&
    (!heartbeat?.lastPingAt || startedAt > new Date(heartbeat.lastPingAt)) &&
    clockNow - startedAt.getTime() <= ((monitor.frequencyMinutes ?? 0) + (heartbeat?.graceMinutes ?? 0)) * 60_000
      ? startedAt
      : null;
  // The summary comes from the server render; a heartbeat's status changes within ~30 s of a ping or failure, and
  // "Last checked" counts from the server's last check, so keep reloading an open page so neither goes stale.
  useEffect(() => {
    if (isNotificationView) return;
    // A hidden tab skips the server render; the next tick after it is shown catches up.
    // The ping table, stats and charts come from React Query, which router.refresh() does not reload.
    const id = window.setInterval(() => {
      if (document.hidden) return;
      router.refresh();
      void queryClient.invalidateQueries({ queryKey: [...MONITOR_RESULTS_KEY, monitor.id] });
      void queryClient.invalidateQueries({ queryKey: [...MONITOR_STATS_KEY, monitor.id] });
      if (!isHeartbeat) void queryClient.invalidateQueries({ queryKey: [...MONITOR_HISTORY_KEY, monitor.id] });
    }, 30_000);
    return () => window.clearInterval(id);
  }, [isHeartbeat, isNotificationView, router, queryClient, monitor.id]);
  // Never pinged: stays pending and never alerts, so there is no deadline to show
  // Cron schedules default to UTC (as the header says); interval monitors have no zone.
  const heartbeatZone = heartbeat?.timezone || (heartbeat?.cron ? "UTC" : null);
  const neverPinged = Boolean(heartbeat && !heartbeat.lastPingAt);
  const nextPingAt = heartbeat && !neverPinged && heartbeat.nextExpectedAt ? new Date(heartbeat.nextExpectedAt) : null;
  const showHeartbeatSetup = isHeartbeat && !isNotificationView;
  // "Last checked 20s ago" counts seconds, so other monitors tick faster than a heartbeat's minutes.
  useEffect(() => {
    const id = window.setInterval(() => setClockNow(Date.now()), isHeartbeat ? 30_000 : 10_000);
    return () => window.clearInterval(id);
  }, [isHeartbeat]);
  // Wall-clock text waits for hydration (the server's clock is behind the browser's, #418).
  const lastChangeAt = selectedLocation === "all" ? toValidDate(monitor.lastStatusChangeAt) : null;
  const hasStatusHint = Boolean(lastChangeAt) && (currentActualStatus === "up" || currentActualStatus === "down");
  const statusHint =
    hydrated && lastChangeAt && hasStatusHint
      ? currentActualStatus === "up"
        ? `for ${formatSpan(clockNow - lastChangeAt.getTime())}`
        : `since ${formatSince(lastChangeAt, clockNow)}`
      : undefined;
  // A selected location shows its own last check; "all" the monitor's latest.
  const lastCheckAt =
    selectedLocation === "all"
      ? toValidDate(monitor.lastCheckedAt) ?? toValidDate(latestResult?.checkedAt)
      : toValidDate(latestResult?.checkedAt);
  const missingChecks = hydrated ? missingChecksText(monitor, clockNow) : null;
  // Where this monitor measures: Playwright and agent checks time a run, ping a round trip, port a TCP connect.
  const metricTitle =
    monitor.type === "synthetic_test" ? "Run duration" : monitor.type === "ping_host" ? "Latency" : monitor.type === "port_check" ? "Connect time" : "Response time";
  // What each chart shows, by monitor type, for the info icon beside its title.
  const metricInfo: Record<string, string> = {
    http_request: "Time from sending the request to receiving the full response.",
    website: "Time from sending the request to receiving the full page.",
    ping_host: "Round-trip time of the ping to the host.",
    port_check: "Time to open a TCP connection to the port.",
    synthetic_test: "How long each test run took from start to finish.",
    mcp_server: "Time for the MCP server to answer the check.",
  };
  const availabilityInfo = (
    <InfoPopover
      label="About availability"
      title="Availability overview"
      description={isHeartbeat ? "One bar per expected ping, oldest on the left." : "One bar per time slot, oldest on the left."}
      bullets={
        isHeartbeat
          ? ["Green: a success ping was received.", "Red: the run was missed or reported a failure."]
          : ["Green: every check passed.", "Amber: some checks failed.", "Red: every check failed.", "Grey: no checks ran.", "Shaded bands are maintenance windows."]
      }
    />
  );
  const metricChartInfo = (
    <InfoPopover
      label={`About ${isHeartbeat ? "run duration" : metricTitle.toLowerCase()}`}
      title={isHeartbeat ? "Run duration" : metricTitle}
      description={isHeartbeat ? "Time between the /start ping and the ping that finishes the run." : (metricInfo[monitor.type] ?? "How long each check took.")}
      bullets={isHeartbeat ? undefined : [
        "Each point is the average for its time slot.",
        "Red dots mark slots with failed checks.",
        ...(monitor.config?.aiEndpoint ? ["The second line is the time to the first token."] : []),
      ]}
    />
  );
  // AI endpoint preset: extra stats from the latest check; a plain HTTP monitor shows none of this
  const aiEndpoint = monitor.config?.aiEndpoint as { model?: string } | undefined;
  const latestAi = aiEndpoint ? aiDetails(latestResult) : undefined;
  const aiHost = (() => {
    try {
      return new URL(monitor.target || monitor.url || "").hostname;
    } catch {
      return monitor.target || monitor.url || "";
    }
  })();

  // MCP Monitor: tool count, protocol and server identity come from the latest check; the tool list from the stored baseline
  const isMcp = monitor.type === "mcp_server";
  // Synthetic monitors on an agent test store details.agent; the column shows when any loaded result (not just this page) has it, so paging does not toggle it.
  const agentPassRate = (r: { details?: unknown }) => (r.details as { agent?: { passRate?: unknown } } | undefined)?.agent?.passRate;
  const showPassRate = monitor.type === "synthetic_test" && [...paginatedTableResults, ...(monitor.recentResults ?? [])].some((r) => typeof agentPassRate(r) === "number");
  const latestMcp = isMcp ? latestResult?.details?.mcp : undefined;
  const mcpServer = latestMcp?.serverName
    ? `${latestMcp.serverName}${latestMcp.serverVersion ? ` ${latestMcp.serverVersion}` : ""}`
    : null;
  // Server and protocol are small muted text in the Tools panel header, not a stat card.
  const mcpMeta = [mcpServer, latestMcp?.protocol ? `MCP ${latestMcp.protocol}` : null].filter(Boolean).join(" · ") || null;
  const mcpFailure = isMcp && latestResult && !latestResult.isUp ? latestResult.details?.errorMessage || "Check failed" : null;

  // Prepare data for AvailabilityBarChart (single location or filtered)
  const availabilityTimelineData = useMemo(() => {
    if (!monitor.recentResults || monitor.recentResults.length === 0) {
      return [];
    }

    const filteredResults =
      selectedLocation === "all"
        ? monitor.recentResults
        : monitor.recentResults.filter((r) => r.location === selectedLocation);

    return filteredResults
      .map((r) => {
        const timestamp =
          typeof r.checkedAt === "string" ? parseISO(r.checkedAt) : r.checkedAt;
        const locationCode = r.location ?? null;
        const locationMetadata = locationCode
          ? getMetadataForLocation(locationCode)
          : undefined;

        return {
          t: timestamp.getTime(),
          total: 1,
          up: r.isUp ? 1 : 0,
          locationCode,
          locationName: locationMetadata?.name ?? null,
          locationFlag: locationMetadata?.flag ?? null,
        } satisfies AvailabilityPoint;
      })
      .reverse();
  }, [monitor.recentResults, selectedLocation, getMetadataForLocation]);

  // Range charts: one bar / point per server bucket. Buckets before the monitor existed or past retention are
  // marked, so they are drawn empty and never as downtime.
  const rangeInfo = MONITOR_RANGES.find((r) => r.value === range)!;
  // While a new range loads, the bars still show the previous payload: label them with that payload's range.
  const shownRangeInfo = (history && MONITOR_RANGES.find((r) => r.value === history.range)) || rangeInfo;
  const rangeCharts = useMemo(() => {
    if (!history) return null;
    const created = monitor.createdAt ? Date.parse(monitor.createdAt) : NaN;
    const retained = history.retainedFrom ?? -Infinity;
    // A bucket ends where the next starts: across a DST change local buckets are an hour shorter or longer.
    const endOf = (i: number) => history.buckets[i + 1]?.t ?? history.buckets[i].t + history.bucketMs;
    const availability: AvailabilityPoint[] = history.buckets.map((b, i) => {
      const end = endOf(i);
      const outside = b.total > 0 ? undefined : end <= created ? "created" as const : end <= retained ? "retention" as const : undefined;
      return { t: b.t, end, total: b.total, up: b.up, outside };
    });
    const label = history.range === "24h" ? "h:mm a" : history.range === "7d" ? "MMM d, h:mm a" : "MMM d";
    const response = history.buckets.map((b, i) => ({
      name: format(new Date(b.t), label),
      t: b.t,
      fullDate: formatPointTime({ t: b.t, end: endOf(i) }),
      time: b.avgMs,
      firstToken: b.firstTokenMs ?? null,
      total: b.total,
      up: b.up,
    }));
    const minutes = history.bucketMs / 60_000;
    const width = minutes < 60 ? `${minutes} minutes` : minutes === 60 ? "hour" : minutes === 1440 ? "day" : `${minutes / 60} hours`;
    return {
      availability,
      response,
      per: `per ${width}`,
      purged: availability.some((p) => p.outside === "retention") ? history.retainedFrom : null,
    };
  }, [history, monitor.createdAt]);
  const historyErrorText = historyError ? "Couldn't load this range." : null;
  // Totals of the previous range or location stay hidden while the next loads, so a card never shows another's number.
  // A failed switch can leave the previous range's data in place: never show its totals under the new range's title.
  const rangeSummary = history && !historyStale && !historyError && history.range === range ? history.summary : undefined;
  // The notification view can show a monitor of another project, which /history (scoped to the active project)
  // refuses: it keeps the server-rendered latest checks, without the range switch.
  const showRange = !isNotificationView;
  const rangeErrorTip = historyErrorText && !rangeSummary ? "Couldn't load the totals for this range. Reload the page or switch the range to try again." : undefined;

  // Extract SSL certificate info for website monitors
  // Only locations still configured: a removed one's worker-owned entry can outlive it while no cycle runs (paused).
  const staleLocationCodes = Object.keys(monitor.config?.staleLocations ?? {}).filter(
    (code) => {
      const lc = monitor.config?.locationConfig;
      return Boolean(lc?.enabled && Array.isArray(lc.locations) && lc.locations.length > 1 && lc.locations.includes(code));
    },
  );

  const sslCertificateInfo = useMemo(() => {
    if (monitor.type !== "website") {
      return null;
    }

    // Check if SSL checking is currently enabled in monitor config
    const sslCheckEnabled = monitor.config?.enableSslCheck;

    if (!sslCheckEnabled) {
      return null;
    }

    // The worker saves the last certificate on the monitor; the SSL check runs about daily,
    // so recent results usually carry none. Results remain the fallback for older rows.
    const storedCert = monitor.config?.sslCertificate;
    let targetHost: string | undefined;
    try {
      targetHost = new URL(monitor.target || monitor.url || "").hostname.toLowerCase();
    } catch {
      targetHost = undefined;
    }
    // A certificate read before the target moved to another host is stale until the next check
    if (storedCert && storedCert.daysRemaining !== undefined && storedCert.host === targetHost) {
      // Count from validTo so the badge stays current between reads; the stored count until hydration (#418)
      const validToMs = storedCert.validTo ? Date.parse(storedCert.validTo) : NaN;
      return {
        validTo: storedCert.validTo,
        daysRemaining: Number.isNaN(validToMs) || !hydrated
          ? storedCert.daysRemaining
          : Math.ceil((validToMs - Date.now()) / 86_400_000),
        valid: storedCert.valid,
        issuer: storedCert.issuer,
        subject: storedCert.subject,
      };
    }

    // Stored certificate is from another host: results are older still, so wait for the next read
    if (storedCert?.host && storedCert.host !== targetHost) {
      return null;
    }

    if (!monitor.recentResults || monitor.recentResults.length === 0) {
      return null;
    }

    // Find the most recent result with SSL certificate data
    const resultWithSsl = monitor.recentResults.find((r) => {
      return (
        r.details &&
        typeof r.details === "object" &&
        "sslCertificate" in r.details &&
        r.details.sslCertificate
      );
    });

    if (
      !resultWithSsl ||
      !resultWithSsl.details ||
      !("sslCertificate" in resultWithSsl.details)
    ) {
      return null;
    }

    const sslCert = resultWithSsl.details
      .sslCertificate as DBMonitorResultDetailsType["sslCertificate"];

    if (!sslCert) {
      return null;
    }

    return {
      validTo: sslCert.validTo,
      daysRemaining: sslCert.daysRemaining,
      valid: sslCert.valid,
      issuer: sslCert.issuer,
      subject: sslCert.subject,
    };
  }, [monitor.type, monitor.recentResults, monitor.config, monitor.target, monitor.url, hydrated]);

  const locationFilter =
    availableLocations.length > 1 ? (
      <LocationFilterDropdown
        selectedLocation={selectedLocation}
        availableLocations={availableLocations}
        onLocationChange={setSelectedLocation}
        className="w-[200px]"
      />
    ) : undefined;

  // Result, Checked At, Location, Response and Error, plus the type's own columns.
  const resultColumnCount = 5 + (aiEndpoint ? 2 : 0) + (isMcp ? 1 : 0) + (showPassRate ? 1 : 0);
  // Skeleton rows on the first load and while a new page or page size loads; a background refresh keeps the rows.
  const showResultsSkeleton = (isLoadingResults && paginatedTableResults.length === 0) || isPlaceholderResults;

  // Use pagination metadata from API
  const totalPages = paginationMeta?.totalPages || 0;
  const currentResultsCount = paginatedTableResults.length;
  const totalResultsCount = paginationMeta?.total || 0;

  // Reset page when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedDate, selectedLocation, failuresOnly]);

  // A larger fitted page size can leave the current page past the end
  useEffect(() => {
    if (totalPages > 0 && currentPage > totalPages) setCurrentPage(totalPages);
  }, [totalPages, currentPage]);

  // Days the date filter can pick: today back to the oldest kept day (local time). With retention unknown, back to
  // the monitor's creation day.
  const retentionDays = monitor.resultRetention?.days;
  const createdAt = toValidDate(monitor.createdAt);
  const today = startOfDay(new Date());
  // Cleanup deletes rows older than N x 24h, so the day N days back still holds part of its checks. Never before
  // the monitor existed.
  // Cleanup keeps rows from the UTC start of the day `retentionDays` ago: the first selectable local day holds that instant.
  const retentionStart = retentionDays ? startOfDay(rawCutoff(retentionDays)) : undefined;
  const createdDay = createdAt ? startOfDay(createdAt) : undefined;
  const firstSelectableDay =
    retentionStart && createdDay
      ? (retentionStart > createdDay ? retentionStart : createdDay)
      : retentionStart ?? createdDay;
  const retentionHint = retentionDays
    ? `Check details are kept for ${retentionDays} days${monitor.resultRetention?.onPlan ? " on your plan" : ""}.`
    : undefined;
  const checksNoun = failuresOnly ? "failed checks" : "checks";
  // A failed request must not read as "every check passed".
  const emptyTitle = resultsError
    ? "Could not load check results"
    : failuresOnly
    ? "No failed checks"
    : selectedDate
      ? "No checks on this day"
      : "No check results available";
  const emptyDescription = resultsError
    ? "Something went wrong while loading the checks."
    : failuresOnly
    ? selectedDate
      ? `No failed checks on ${format(selectedDate, "MMMM d, yyyy")}.`
      : retentionDays
        ? `No check failed in the last ${retentionDays} days.`
        : "No recent check failed."
    : selectedDate
      ? "Pick another day or clear the date filter."
      : "Check results will appear here once monitoring begins.";

  const clearDateFilter = () => {
    setSelectedDate(undefined);
    setIsCalendarOpen(false);
  };

  // Date and failures-only filters, shared by the check results and the heartbeat ping history.
  const resultsFilters = (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-2 pr-1">
        <Switch
          id="monitor-results-failures-only"
          checked={failuresOnly}
          onCheckedChange={setFailuresOnly}
          data-testid="failures-only-toggle"
        />
        <Label htmlFor="monitor-results-failures-only" className="text-sm font-normal">
          Failures only
        </Label>
      </div>
      {selectedDate && (
        <Button
          variant="outline"
          size="sm"
          onClick={clearDateFilter}
          className="h-8"
        >
          <X className="h-3 w-3 mr-1" />
          Clear
        </Button>
      )}
      <Popover
        open={isCalendarOpen}
        onOpenChange={setIsCalendarOpen}
      >
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" className="h-8">
            <CalendarIcon className="h-3 w-3 mr-1" />
            {selectedDate
              ? format(selectedDate, "MMM d")
              : "Filter by date"}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="end">
          <CalendarComponent
            mode="single"
            selected={selectedDate}
            onSelect={(date: Date | undefined) => {
              setSelectedDate(date);
              setIsCalendarOpen(false);
            }}
            disabled={(date: Date) =>
              date > new Date() || (firstSelectableDay !== undefined && date < firstSelectableDay)
            }
            startMonth={firstSelectableDay}
            endMonth={today}
            initialFocus
          />
          {retentionHint && (
            <p className="max-w-[16rem] border-t px-3 py-2 text-xs text-muted-foreground" data-testid="results-retention-hint">
              {retentionHint}
            </p>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );

  return (
    <>
      <div className={fitResults ? "flex min-h-0 flex-1 flex-col" : "h-full"}>
        {/* Logo, breadcrumbs, and user nav for notification view */}
        {isNotificationView && (
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <SupercheckLogo className="h-8 w-8" />
              <div className="flex items-center gap-2 text-sm">
                <Link
                  href="/"
                  className="text-xl font-semibold text-foreground hover:opacity-80 transition-opacity"
                >
                  Supercheck
                </Link>

                <span className="mx-2 text-muted-foreground/30">|</span>
                <Link
                  href="/"
                  aria-label="Home"
                  className="flex items-center gap-1 hover:text-foreground transition-colors text-muted-foreground"
                >
                  <Home className="h-4 w-4" />
                </Link>
                <span className="mx-1 text-muted-foreground">/</span>
                <span className="text-foreground">Monitor report</span>
              </div>
            </div>
            <NavUser />
          </div>
        )}

        {/* Status and Type Header */}
        <div className="border rounded-lg p-4 mb-4 shadow-sm bg-card shrink-0" data-testid="monitor-detail-header">
          {/* The actions move below a name that does not fit beside them. The target takes no part in that: it truncates (full text in the title). */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 max-w-full flex-1 basis-60 items-center gap-3 lg:basis-auto">
              {!isNotificationView && (
                <Button
                  variant="outline"
                  size="icon"
                  className="h-8 w-8 shrink-0"
                  onClick={() => router.push("/monitors")}
                >
                  <ChevronLeft className="h-4 w-4" />
                  <span className="sr-only">Back to monitors</span>
                </Button>
              )}
              <div className="min-w-0 flex-1">
                <h1 className="text-2xl font-semibold flex min-w-0 items-center gap-2 mt-1">
                  {monitorTypeInfo?.icon && (
                    <monitorTypeInfo.icon
                      className={`h-6 w-6 shrink-0 ${monitorTypeInfo.color}`}
                    />
                  )}
                  <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]" title={monitor.name} data-testid="monitor-detail-name">
                    {monitor.name}
                  </span>
                </h1>
                <div className={isHeartbeat ? "flex flex-wrap items-center gap-x-2 gap-y-1" : "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:w-0 lg:min-w-full lg:flex-nowrap"}>
                  {heartbeat && <HeartbeatStateBadge state={heartbeat.state} />}
                  {/* Only when the badge and the stored status agree: an unswept /fail shows Down before the status moves. */}
                  {heartbeat && heartbeat.state === currentActualStatus && (heartbeat.state === "up" || heartbeat.state === "down") && statusHint && (
                    <span className="text-sm text-muted-foreground" data-testid="heartbeat-status-hint">{statusHint}</span>
                  )}
                  {/* Needs the project context, which the notification view has none of. */}
                  {!isNotificationView && <MaintenanceStatus monitorId={monitor.id} />}
                  <div
                    className={isHeartbeat ? "flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground" : "min-w-0 truncate text-sm text-muted-foreground"}
                    title={isHeartbeat ? undefined : maskUrlPassword(monitor.url || monitor.target) ?? undefined}
                    data-testid="monitor-detail-target"
                  >
                    {isHeartbeat && heartbeat ? (
                      <>
                        <span data-testid="monitor-heartbeat-subtitle">
                          {heartbeat.cron
                            ? `Cron ${heartbeat.cron} (${heartbeat.timezone || "UTC"})`
                            : `Every ${formatHeartbeatMinutes(monitor.frequencyMinutes)}`}{" "}
                          · grace {formatHeartbeatMinutes(heartbeat.graceMinutes)}
                        </span>
                      </>
                    ) : aiEndpoint ? (
                      <span data-testid="monitor-ai-subtitle">
                        {aiHost}
                        {aiEndpoint.model ? ` · ${aiEndpoint.model}` : ""}
                      </span>
                    ) : monitor.type === "synthetic_test" &&
                      monitor.config?.testId ? (
                      <>
                        <span className="font-medium">Test ID:</span>{" "}
                        {monitor.config.testId}
                      </>
                    ) : monitor.type === "port_check" &&
                      monitor.config?.port ? (
                      `${maskUrlPassword(monitor.target || monitor.url)}:${monitor.config.port}`
                    ) : monitor.type === "http_request" &&
                      monitor.config?.method ? (
                      `${monitor.config.method.toUpperCase()} ${maskUrlPassword(
                        monitor.url || monitor.target
                      )}`
                    ) : (
                      maskUrlPassword(monitor.url || monitor.target)
                    )}
                  </div>
                  {(monitor.url ||
                    monitor.target ||
                    (monitor.type === "synthetic_test" &&
                      monitor.config?.testId)) && (
                      <button
                        onClick={() =>
                          handleCopy(
                            monitor.type === "synthetic_test" &&
                              monitor.config?.testId
                              ? monitor.config.testId
                              : monitor.url || monitor.target || "",
                            monitor.type === "synthetic_test" ? "Test ID" : "URL"
                          )
                        }
                        className="shrink-0 rounded p-1 transition-colors hover:bg-muted"
                        title={`Copy ${monitor.type === "synthetic_test" ? "Test ID" : "URL"
                          }`}
                      >
                        <Copy className={`h-3.5 w-3.5 ${ACTION_ICON.copy}`} />
                      </button>
                    )}
                </div>
                {!isNotificationView && monitor.openIncidents && <OpenIncidentLink incidents={monitor.openIncidents} />}
                {/* Needs project context, which the notification view has none of. */}
                {!isNotificationView && <MonitorTagList monitorId={monitor.id} />}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:flex-nowrap" data-testid="monitor-detail-actions">
              {/* Alert Status Indicators */}
              <div className="flex items-center gap-1 ml-1 mr-1">
                {/* Main Alert Status */}
                <div className="mr-1">
                  <IconHint label={monitor.alertConfig?.enabled ? "Alerts enabled" : "Alerts disabled"}>
                    <span
                      className={`flex items-center justify-center h-10 w-10 rounded-full ${monitor.alertConfig?.enabled ? "bg-success/10" : "bg-muted"}`}
                    >
                      {monitor.alertConfig?.enabled ? (
                        <Bell className="h-5 w-5 text-success" />
                      ) : (
                        <BellOff className="h-5 w-5 text-muted-foreground" />
                      )}
                    </span>
                  </IconHint>
                </div>

                {monitor.alertConfig?.enabled && (
                  <div className="flex items-center space-x-2 text-xs text-muted-foreground">
                    {monitor.alertConfig.alertOnFailure && (
                      <IconHint label="Monitor failure alert">
                        <XCircle className="h-4 w-4 text-failure" />
                      </IconHint>
                    )}
                    {monitor.alertConfig.alertOnRecovery && (
                      <IconHint label="Monitor recovery alert">
                        <CheckCircle className="h-4 w-4 text-success" />
                      </IconHint>
                    )}
                    {monitor.alertConfig.alertOnSslExpiration &&
                      monitor.type === "website" &&
                      monitor.config?.enableSslCheck && (
                        <IconHint label="SSL expiration alert">
                          <Shield className="h-4 w-4 text-automate" />
                        </IconHint>
                      )}
                  </div>
                )}
              </div>

              {/* The whole monitor is silent, so the status shown is old. */}
              {missingChecks && (
                <div
                  className="flex items-center px-2 py-2 rounded-md border bg-warning/10 border-warning/30"
                  data-testid="missing-checks"
                >
                  <ClockAlert className="h-4 w-4 mr-1 shrink-0 text-warning" aria-hidden="true" />
                  <span className="text-xs text-warning">{missingChecks}</span>
                </div>
              )}

              {/* Locations with no result for 3 intervals (worker-owned `staleLocations`); the monitor can still look green */}
              {staleLocationCodes.length > 0 && !missingChecks && (
                <div
                  className="flex items-center px-2 py-2 rounded-md border bg-warning/10 border-warning/30"
                  data-testid="stale-locations"
                >
                  <AlertCircle className="h-4 w-4 mr-1 text-warning" />
                  <span className="text-xs text-warning">
                    No recent results from {staleLocationCodes.join(", ")}
                  </span>
                </div>
              )}

              {/* SSL Certificate Expiry for Website Monitors */}
              {monitor.type === "website" &&
                sslCertificateInfo &&
                sslCertificateInfo.daysRemaining !== undefined && (
                  <div
                    className={`flex items-center px-2 py-2 rounded-md border ${sslCertificateInfo.daysRemaining <= 7 || sslCertificateInfo.valid === false
                      ? "bg-failure/10 border-failure/30"
                      : sslCertificateInfo.daysRemaining <= 30
                        ? "bg-warning/10 border-warning/30"
                        : "bg-success/10 border-success/30"
                      }`}
                    title={sslCertificateInfo.validTo && hydrated ? `Certificate valid until ${formatTimestamp(sslCertificateInfo.validTo)}` : "SSL enabled"}
                  >
                    <Shield
                      className={`h-4 w-4 mr-1 ${sslCertificateInfo.daysRemaining <= 7 || sslCertificateInfo.valid === false
                        ? "text-failure"
                        : sslCertificateInfo.daysRemaining <= 30
                          ? "text-warning"
                          : "text-success"
                        }`}
                    />
                    <span
                      className={`text-xs ${sslCertificateInfo.daysRemaining <= 7 || sslCertificateInfo.valid === false
                        ? "text-failure"
                        : sslCertificateInfo.daysRemaining <= 30
                          ? "text-warning"
                          : "text-success"
                        }`}
                    >
                      SSL:{" "}
                      {sslCertificateInfo.daysRemaining <= 0
                        ? "expired"
                        : sslCertificateInfo.valid === false
                          ? "invalid certificate"
                          : `${sslCertificateInfo.daysRemaining}d remaining`}
                    </span>
                  </div>
                )}

              {/* Debug info for SSL when enabled but no certificate data */}
              {monitor.type === "website" &&
                monitor.config?.enableSslCheck &&
                !sslCertificateInfo && (
                  <div
                    className="flex items-center px-2 py-2 rounded-md border bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800"
                    title="SSL enabled but no certificate data available"
                  >
                    <Shield className="h-4 w-4 mr-1 text-blue-600 dark:text-blue-400" />
                    <span className="text-xs text-blue-700 dark:text-blue-300">
                      SSL: No certificate data yet
                    </span>
                  </div>
                )}

              {/* Action buttons - only show if user has manage permissions and not notification view */}
              {!isNotificationView && (
                <>
                  {permissionsReady && canEditMonitor && !isHeartbeat && (
                    <CheckNowButton
                      key={monitor.id}
                      monitorId={monitor.id}
                      disabledReason={monitor.status === "paused" || monitor.enabled === false ? "This monitor is paused. Resume it first." : undefined}
                      onResult={() => {
                        invalidateMonitorCaches(queryClient, monitor.id);
                        router.refresh();
                      }}
                    />
                  )}

                  <Button
                    variant="outline"
                    size="sm"
                    onClick={
                      permissionsReady && canToggleMonitor
                        ? handleToggleStatus
                        : undefined
                    }
                    disabled={!permissionsReady || !canToggleMonitor}
                    className={
                      !permissionsReady || !canToggleMonitor
                        ? "opacity-50 cursor-not-allowed"
                        : ""
                    }
                    aria-label={monitor.status === "paused" ? "Resume" : "Pause"}
                    title={
                      !permissionsReady
                        ? "Checking permissions"
                        : canToggleMonitor
                          ? "Pause or resume monitor"
                          : "Insufficient permissions to control monitors"
                    }
                  >
                    {monitor.status === "paused" ? (
                      <Play className={`h-4 w-4 2xl:mr-2 ${ACTION_ICON.resume}`} />
                    ) : (
                      <Pause className={`h-4 w-4 2xl:mr-2 ${ACTION_ICON.pause}`} />
                    )}
                    {/* Pause, Edit, Delete and AI Analyze are icon-only below 2xl (1536px), so the header never wraps. */}
                    <span className="hidden 2xl:inline">{monitor.status === "paused" ? "Resume" : "Pause"}</span>
                  </Button>

                  {/* An open incident is shown under the name instead; null means the person may not view incidents. */}
                  {monitor.openIncidents === null || monitor.openIncidents?.length ? null : (
                    <NewIncidentAction variant="detail" defaults={{ monitorId: monitor.id }} />
                  )}
                  {/* Its "In maintenance" banner is shown under the name instead. */}
                  <div className="shrink-0 empty:hidden [&_[data-testid=maintenance-banner]]:hidden">
                    <MonitorMaintenanceBar monitorId={monitor.id} />
                  </div>

                  <Button
                    variant="outline"
                    size="sm"
                    onClick={
                      permissionsReady && canEditMonitor
                        ? () => router.push(`/monitors/${monitor.id}/edit`)
                        : undefined
                    }
                    disabled={!permissionsReady || !canEditMonitor}
                    className="flex items-center"
                    aria-label="Edit"
                    title={
                      !permissionsReady
                        ? "Checking permissions"
                        : canEditMonitor
                          ? "Edit monitor"
                          : "Insufficient permissions to edit monitors"
                    }
                  >
                    <Edit3 className={`h-4 w-4 2xl:mr-1 ${ACTION_ICON.edit}`} />
                    <span className="hidden 2xl:inline">Edit</span>
                  </Button>

                  <Button
                    variant="outline"
                    size="sm"
                    onClick={
                      permissionsReady && canDeleteMonitor
                        ? () => setShowDeleteDialog(true)
                        : undefined
                    }
                    disabled={!permissionsReady || !canDeleteMonitor}
                    className={`flex items-center ${
                      !permissionsReady || !canDeleteMonitor ? "opacity-50 cursor-not-allowed" : ""
                    }`}
                    aria-label="Delete"
                    title={
                      !permissionsReady
                        ? "Checking permissions"
                        : canDeleteMonitor
                          ? "Delete monitor"
                          : "Insufficient permissions to delete monitors"
                    }
                  >
                    <Trash2 className={`h-4 w-4 2xl:mr-1 ${ACTION_ICON.delete}`} />
                    <span className="hidden 2xl:inline">Delete</span>
                  </Button>

                  <AIMonitorAnalyzeButton
                    monitorId={monitor.id}
                    monitorName={monitor.name}
                    monitorType={monitor.type}
                    disabled={!permissionsReady || !canEditMonitor}
                  />
                </>
              )}

              {/* In notification view, just show project name without action buttons */}
              {isNotificationView && monitor.projectName && (
                <div className="flex items-center px-2 py-2 rounded-md border bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800">
                  <FolderOpen className="h-4 w-4 mr-1 text-blue-600 dark:text-blue-400" />
                  <span className="text-xs text-blue-700 dark:text-blue-300">
                    {monitor.projectName}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Metric groups: the current state and the selected range's totals; a heartbeat shows its pings and uptime. */}
          {heartbeat ? (
          <div className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-3" data-testid="heartbeat-overview">
            <MetricGroup title="Pings">
              <MetricStat
                icon={<Clock className="h-4 w-4 text-automate" />}
                label="Last ping"
                valueTestId="heartbeat-stat-last-ping"
                value={heartbeat.lastPingAt ? (hydrated ? formatPingAgo(new Date(heartbeat.lastPingAt), clockNow) : null) : "No pings yet"}
                tooltip={heartbeat.lastPingAt ? formatStampInZone(new Date(heartbeat.lastPingAt), heartbeatZone) : undefined}
              />
              <MetricStat
                icon={<CalendarClock className="h-4 w-4 text-automate" />}
                label="Next ping"
                valueTestId="heartbeat-stat-next"
                value={heartbeat.state === "paused" ? "Paused" : nextPingAt && hydrated ? formatPingDue(nextPingAt, clockNow) : null}
                tooltip={heartbeat.state !== "paused" && nextPingAt ? formatStampInZone(nextPingAt, heartbeatZone) : undefined}
              />
              {heartbeat.lastExitCode != null && (
                <MetricStat
                  icon={<Terminal className="h-4 w-4 text-muted-foreground" />}
                  label="Exit code"
                  valueTestId="heartbeat-stat-exit-code"
                  value={String(heartbeat.lastExitCode)}
                  tooltip="Exit code sent with the last ping"
                />
              )}
              {tracksRunDuration && (
                <MetricStat
                  icon={<Timer className="h-4 w-4 text-automate" />}
                  label="Last run"
                  valueTestId="heartbeat-stat-duration"
                  value={runningSince ? (hydrated ? formatRunningFor(runningSince, clockNow) : null) : lastRunDuration}
                  tooltip={runningSince ? `Started ${formatStampInZone(runningSince, heartbeatZone)}` : undefined}
                />
              )}
            </MetricGroup>
            <MetricGroup title="Uptime">
              <MetricStat
                icon={<TrendingUp className="h-4 w-4 text-success" />}
                label="Last 24 hours"
                value={naToNull(calculatedMetrics.uptime24h)}
              />
              <MetricStat
                icon={<TrendingUp className="h-4 w-4 text-success" />}
                label="Last 30 days"
                value={naToNull(calculatedMetrics.uptime30d)}
              />
              <MetricStat
                icon={<XCircle className="h-4 w-4 text-failure" />}
                label="Failed (24h)"
                valueTestId="heartbeat-stat-failed"
                value={monitorStats ? `${monitorStats.period24h.totalChecks - monitorStats.period24h.upChecks} of ${monitorStats.period24h.totalChecks}` : null}
                tooltip={monitorStats ? "Missed or failed pings out of all pings recorded in the last 24 hours" : undefined}
              />
              <MetricStat
                icon={<XCircle className="h-4 w-4 text-failure" />}
                label="Failed (30d)"
                valueTestId="heartbeat-stat-failed-30d"
                value={monitorStats ? `${monitorStats.period30d.totalChecks - monitorStats.period30d.upChecks} of ${monitorStats.period30d.totalChecks}` : null}
                tooltip={monitorStats ? "Missed or failed pings out of all pings recorded in the last 30 days" : undefined}
              />
            </MetricGroup>
          </div>
          ) : !isHeartbeat && (
          <div className={`${showRange ? "mt-2" : "mt-4"} grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-3 lg:[&>div>.grid]:gap-2`}>
            <MetricGroup title="Current">
              <MetricStat
                icon={<StatusHeaderIcon status={currentActualStatus} />}
                label="Status"
                valueTestId="monitor-stat-status"
                // Before hydration the line is reserved (empty), so the cards do not grow once it appears.
                hint={statusHint ?? (hasStatusHint ? "" : undefined)}
                value={
                  statusInfo?.label ??
                  (currentActualStatus
                    ? currentActualStatus.charAt(0).toUpperCase() +
                      currentActualStatus.slice(1)
                    : "Pending")
                }
              />
              <MetricStat
                icon={<Clock className="h-4 w-4 text-automate" />}
                label="Interval"
                value={
                  monitor.frequencyMinutes ? `${monitor.frequencyMinutes}m` : null
                }
              />
              <MetricStat
                icon={<Activity className="h-4 w-4 text-automate" />}
                label="Resp Time"
                valueTestId="monitor-stat-resp-time"
                value={currentResponseTime === "N/A" ? null : currentResponseTime}
                hint={respTimeHint}
                tooltip={respTimeTooltip}
              />
              <MetricStat
                icon={<CalendarClock className="h-4 w-4 text-automate" />}
                label="Last checked"
                valueTestId="monitor-stat-last-checked"
                value={hydrated && lastCheckAt ? formatCheckedAgo(lastCheckAt, clockNow) : null}
                tooltip={hydrated && lastCheckAt ? formatTimestamp(lastCheckAt, { seconds: true }) : undefined}
              />
            </MetricGroup>

            {/* Follows the range switch, from the same response as the charts (the totals of the range). Not shown in the notification view: that monitor may be in another project, which the history read refuses. */}
            {showRange && (
              <MetricGroup title={rangeInfo.label}>
                <MetricStat
                  icon={<TrendingUp className="h-4 w-4 text-success" />}
                  label="Uptime"
                  valueTestId="range-stat-uptime"
                  loading={historyLoading || historyStale}
                  value={rangeSummary?.uptimePercentage != null ? formatUptime(rangeSummary.uptimePercentage) : null}
                  tooltip={rangeErrorTip ?? (rangeSummary?.totalChecks ? `${rangeSummary.upChecks} of ${rangeSummary.totalChecks} checks up` : undefined)}
                />
                <MetricStat
                  icon={<XCircle className="h-4 w-4 text-failure" />}
                  label="Failed"
                  valueTestId="range-stat-failed"
                  loading={historyLoading || historyStale}
                  value={rangeSummary ? `${(rangeSummary.totalChecks - rangeSummary.upChecks).toLocaleString("en-US")} of ${rangeSummary.totalChecks.toLocaleString("en-US")}` : null}
                  tooltip={rangeErrorTip ?? (rangeSummary ? "Failed checks out of all checks in this range" : undefined)}
                />
                <MetricStat
                  icon={<Zap className="h-4 w-4 text-automate" />}
                  label="Avg Resp"
                  loading={historyLoading || historyStale}
                  value={rangeSummary?.avgResponseTimeMs != null ? formatResponseTime(rangeSummary.avgResponseTimeMs) : null}
                  tooltip={rangeErrorTip}
                />
                <MetricStat
                  icon={<ChartNoAxesCombined className="h-4 w-4 text-automate" />}
                  label="P95 Resp"
                  loading={historyLoading || historyStale}
                  value={rangeSummary?.p95ResponseTimeMs != null ? formatResponseTime(rangeSummary.p95ResponseTimeMs) : null}
                  tooltip={rangeErrorTip}
                />
              </MetricGroup>
            )}
          </div>
          )}
          {/* Needs project context, which the notification view has none of. */}
          {!isNotificationView && (
            <MonitorWhenItFails
              monitorId={monitor.id}
              alertConfig={monitor.alertConfig}
              mayViewIncidents={monitor.openIncidents !== null}
              mayEdit={permissionsReady && canEditMonitor}
            />
          )}
        </div>

        {isHeartbeat ? (
          // Desktop: setup and availability on the left, ping history on the right, both filling the window height.
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,min(46%,38rem))] lg:grid-rows-[minmax(22rem,1fr)]" data-testid="heartbeat-layout">
            {/* The row takes the window height like the other layouts (use-fit-panel-rows needs a height that does not depend on its rows); the two charts share what the ping URL card leaves. */}
            <div className="flex min-h-0 min-w-0 flex-col gap-4">
              {showHeartbeatSetup && (
                <HeartbeatPingUrlPanel
                  monitorId={monitor.id}
                  canManage={permissionsReady && canEditMonitor}
                  pending={heartbeat?.state === "pending"}
                />
              )}
              {/* Stacked like the other monitors: availability, then run duration once the job calls /start. */}
              <div className={fitResults ? "flex min-h-[8rem] flex-1 flex-col" : "shrink-0"}>
                <AvailabilityBarChart
                  titleInfo={availabilityInfo}
                  data={availabilityTimelineData}
                  description={`Latest ${availabilityTimelineData.length} pings`}
                  fill={fitResults}
                  headerActions={locationFilter ?? undefined}
                  footer={
                    hasRunDurations ? undefined : (
                      <span data-testid="heartbeat-run-duration-hint">
                        Call <span className="font-mono">/start</span> when the job begins to record how long it runs.
                      </span>
                    )
                  }
                />
              </div>
              {hasRunDurations && (
                <div className={fitResults ? "flex min-h-[8rem] flex-1 flex-col" : "h-[400px]"}>
                  <ResponseTimeBarChart
                    titleInfo={metricChartInfo}
                    data={responseTimeData}
                    title="Run duration"
                    description={`Latest ${responseTimeData.length} runs.`}
                    formatValue={(ms) => formatRunDuration(ms) ?? formatResponseTime(ms)}
                    empty={{
                      description: "Time between a /start ping and the ping that finishes the run.",
                      heading: "No run durations yet",
                      hint: "Call /start when the job begins to record how long it runs.",
                    }}
                  />
                </div>
              )}
            </div>
            <FitPanel fit={fitResults} minHeight="lg:min-h-[12rem]">
              <HeartbeatPingHistory
                // Previous rows stay as placeholders while a new page or filter loads; show the skeleton instead so they are never labelled as the new filter.
                results={showResultsSkeleton ? [] : paginatedTableResults}
                isLoading={showResultsSkeleton}
                error={resultsError}
                onRetry={() => void refetchResults()}
                page={currentPage}
                totalPages={totalPages}
                total={totalResultsCount}
                onPageChange={setCurrentPage}
                onFitRows={fitResults ? setFitRows : undefined}
                showDuration={tracksRunDuration}
                timeZone={heartbeatZone}
                headerActions={resultsFilters}
                filter={
                  failuresOnly || selectedDate
                    ? {
                        noun: `${failuresOnly ? "failed or missed " : ""}${totalResultsCount === 1 ? "ping" : "pings"}${selectedDate ? ` on ${format(selectedDate, "MMMM d, yyyy")}` : ""}`,
                        emptyTitle: failuresOnly ? "No failed or missed pings" : "No pings on this day",
                        emptyDescription: failuresOnly
                          ? selectedDate
                            ? `No failed or missed pings on ${format(selectedDate, "MMMM d, yyyy")}.`
                            : "No failed or missed pings in the kept history."
                          : "Pick another day or clear the date filter.",
                      }
                    : undefined
                }
              />
            </FitPanel>
          </div>
        ) : (
        // Desktop: the page fits the window; the charts share the left column and the wider results fill the right one.
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,min(46%,38rem))] lg:grid-rows-[minmax(22rem,1fr)]">
          {/* Both charts share the column height, so the results panel sets the page height. */}
          <div className="flex min-h-0 min-w-0 flex-col gap-4">
            <div className="shrink-0">
              <AvailabilityBarChart
                titleInfo={availabilityInfo}
                data={showRange ? rangeCharts?.availability ?? [] : availabilityTimelineData}
                description={
                  !showRange
                    ? `Latest ${availabilityTimelineData.length} checks`
                    : rangeCharts ? `Uptime ${rangeCharts.per}, ${shownRangeInfo.label.toLowerCase()}` : `Uptime, ${shownRangeInfo.label.toLowerCase()}`
                }
                startLabel={showRange ? `${shownRangeInfo.short} ago` : undefined}
                maintenance={showRange ? history?.maintenance : undefined}
                fill={fitResults}
                loading={showRange && historyLoading}
                stale={showRange && historyStale}
                error={showRange ? historyErrorText : null}
                onRetry={() => void refetchHistory()}
                empty={{
                  heading: "No checks in this range",
                  hint: monitor.status === "paused" ? "This monitor is paused." : "Bars appear after the first check.",
                }}
                footer={
                  rangeCharts?.purged
                    ? `Checks before ${format(new Date(rangeCharts.purged), "MMM d, h:mm a")} are no longer kept.`
                    : undefined
                }
                headerActions={
                  <div className="flex flex-wrap items-center justify-end gap-2">
                      {aiEndpoint && (
                        <AiEndpointButton requestedModel={aiEndpoint.model} latest={latestAi} pending={!latestResult} />
                      )}
                      {isMcp && (
                        <McpToolsButton
                          baseline={monitor.config?.mcpState?.baseline}
                          changes={monitor.config?.mcpState?.changes}
                          pending={!latestResult}
                          failure={mcpFailure}
                          meta={mcpMeta}
                        />
                      )}
                      {showRange && <MonitorRangeSwitch value={range} onChange={changeRange} />}
                      {locationFilter}
                  </div>
                }
              />
            </div>

            <div className={fitResults ? "min-h-[10.5rem] flex-1" : "h-[400px]"}>
              <ResponseTimeBarChart
                titleInfo={metricChartInfo}
                data={showRange ? rangeCharts?.response ?? [] : responseTimeData}
                title={metricTitle}
                range={showRange && history ? history.range : undefined}
                until={showRange ? history?.to : undefined}
                maintenance={showRange ? history?.maintenance : undefined}
                description={
                  !showRange
                    ? `Latest ${responseTimeData.length} checks.`
                    : rangeCharts
                      ? `Average of up checks ${rangeCharts.per}.${aiEndpoint && range !== "24h" ? " First token is charted on 24h only." : ""}`
                      : "Average of up checks."
                }
                showFirstToken={Boolean(aiEndpoint) && (!showRange || range === "24h")}
                loading={showRange && historyLoading}
                stale={showRange && historyStale}
                error={showRange ? historyErrorText : null}
                onRetry={() => void refetchHistory()}
                empty={{ heading: "No response times in this range", hint: "Only checks that were up have a response time." }}
              />
            </div>
          </div>

          <FitPanel fit={fitResults} minHeight="lg:min-h-[16rem]">
          <Card className="shadow-sm flex h-full flex-col overflow-hidden">
            <CardHeader className="flex-shrink-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  <CardTitle className="text-lg font-semibold">Recent check results</CardTitle>
                  <InfoPopover
                    label="About recent check results"
                    title="Recent check results"
                    description="Every check this monitor ran, newest first, with where it ran from and how long it took."
                    bullets={["Turn on Failures only to see just the failed checks.", "Filter by date to jump to one day."]}
                  />
                </div>
                {resultsFilters}
              </div>
              <CardDescription>
                {showResultsSkeleton
                  ? "Loading checks…"
                  : selectedDate
                  ? `Showing ${currentResultsCount.toLocaleString("en-US")} of ${totalResultsCount.toLocaleString("en-US")} ${checksNoun} for ${format(
                    selectedDate,
                    "MMMM d, yyyy"
                  )}`
                  : `Showing ${currentResultsCount.toLocaleString("en-US")} of ${totalResultsCount.toLocaleString("en-US")} ${checksNoun}`}
              </CardDescription>
            </CardHeader>
            <CardContent ref={resultsPanelRef} className="p-0 flex-1 flex min-h-0 flex-col">
              {/* Desktop never scrolls here: the page size is the rows that fit, and the columns fit the card width. */}
              <div className="w-full flex-1 overflow-x-auto has-[[data-slot=table-message]]:@container lg:overflow-y-auto">
                <div className="w-full">
                  <table className={`w-full ${aiEndpoint ? "min-w-[600px]" : "min-w-[480px]"} table-fixed lg:min-w-0`}>
                    {/* Location and Error share the leftover width; long text ends in an ellipsis and shows in full on hover. */}
                    <colgroup>
                      <col className="w-[76px]" />
                      <col className="w-[84px]" />
                      <col className={aiEndpoint ? "w-[15%]" : "w-[20%]"} />
                      <col className="w-[80px]" />
                      {aiEndpoint && <col className="w-[84px]" />}
                      {aiEndpoint && <col className="w-[68px]" />}
                      {isMcp && <col className="w-[56px]" />}
                      {showPassRate && <col className="w-[80px]" />}
                      <col />
                    </colgroup>
                    <thead className="bg-background sticky top-0 z-10 border-b">
                      <tr>
                        <th
                          scope="col"
                          className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                        >
                          Result
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                        >
                          Checked At
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                        >
                          Location
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                        >
                          Response
                        </th>
                        {aiEndpoint && (
                          <th
                            scope="col"
                            className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                          >
                            First token
                          </th>
                        )}
                        {aiEndpoint && (
                          <th
                            scope="col"
                            className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                          >
                            Tokens
                          </th>
                        )}
                        {isMcp && (
                          <th
                            scope="col"
                            className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                          >
                            Tools
                          </th>
                        )}
                        {showPassRate && (
                          <th
                            scope="col"
                            className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                          >
                            Pass rate
                          </th>
                        )}
                        <th
                          scope="col"
                          className="px-3 py-3 text-left text-xs font-medium text-muted-foreground whitespace-nowrap"
                        >
                          Error
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-card divide-y divide-border" data-testid="monitor-results-body" aria-busy={showResultsSkeleton || undefined}>
                      {showResultsSkeleton ? (
                        // Placeholder rows the size of the real ones, so the table keeps its shape while it loads.
                        Array.from({ length: resultsPerPage }, (_, index) => (
                          <tr key={`skeleton-${index}`} className="h-[45px]" data-testid="monitor-result-skeleton" aria-hidden="true">
                            {Array.from({ length: resultColumnCount }, (_, cell) => (
                              <td key={cell} className="px-3 py-[11.5px]">
                                <Skeleton className={cell === 0 ? "h-4 w-4 rounded-full" : "h-4 w-3/4"} />
                              </td>
                            ))}
                          </tr>
                        ))
                      ) : paginatedTableResults &&
                        paginatedTableResults.length > 0 ? (
                        paginatedTableResults.map((result) => {
                          const locationMetadata = result.location
                            ? getMetadataForLocation(result.location)
                            : null;
                          const syntheticTestHasFailed =
                            monitor.type === "synthetic_test" && !result.isUp;
                          // The worker keeps a report for passing checks too, so every synthetic check links its run.
                          const syntheticReportAvailable =
                            monitor.type === "synthetic_test" &&
                            Boolean(
                              result.details?.reportUrl ||
                              result.testReportS3Url
                            );

                          // Extract error message from synthetic test failure
                          const syntheticReportError =
                            monitor.type === "synthetic_test" &&
                              syntheticTestHasFailed
                              ? (() => {
                                const detail = result.details;
                                if (!detail) return undefined;
                                const primaryMessage =
                                  typeof detail.errorMessage === "string" &&
                                    detail.errorMessage.trim().length > 0
                                    ? detail.errorMessage.trim()
                                    : undefined;
                                if (primaryMessage) return primaryMessage;
                                const executionErrors =
                                  typeof detail.executionErrors ===
                                    "string" &&
                                    detail.executionErrors.trim().length > 0
                                    ? detail.executionErrors.trim()
                                    : undefined;
                                if (executionErrors) return executionErrors;
                                const executionSummary =
                                  typeof detail.executionSummary ===
                                    "string" &&
                                    detail.executionSummary.trim().length > 0
                                    ? detail.executionSummary.trim()
                                    : undefined;
                                return executionSummary;
                              })()
                              : undefined;

                          // Failure text for the Error column; a successful check has none.
                          const failureText = result.isUp
                            ? undefined
                            : monitor.type === "synthetic_test"
                              ? syntheticReportError
                              : result.details?.errorMessage || "Check failed";

                          return (
                            <tr key={result.id} className="h-[45px] hover:bg-muted/25" data-testid="monitor-result-row">
                              <td className="px-3 py-[11.5px] whitespace-nowrap text-sm">
                                <span className="inline-flex items-center gap-1.5">
                                  <SimpleStatusIcon isUp={result.isUp} />
                                  {result.inMaintenance && (
                                    // Icon-only: the column is narrow. The label is in aria-label and the tooltip.
                                    <TableBadge
                                      tone="purple"
                                      compact
                                      className="px-1.5"
                                      title="Checked during maintenance: no alert, not counted in uptime"
                                      role="img"
                                      aria-label="Checked during maintenance"
                                      data-testid="result-maintenance-badge"
                                    >
                                      <Wrench aria-hidden="true" className="h-3.5 w-3.5" />
                                    </TableBadge>
                                  )}
                                  {syntheticReportAvailable && (
                                    <button
                                      type="button"
                                      className="inline-flex items-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                      aria-label="View test report"
                                      title="View test report"
                                      onClick={() => {
                                        // Use testExecutionId directly from database
                                        const runTestId = result.testExecutionId;
                                        if (runTestId) {
                                          // Use API proxy route like playground does
                                          setSelectedReportUrl(reportViewUrl(runTestId));
                                          setReportModalOpen(true);
                                        } else {
                                          console.error("[Monitor Report] No testExecutionId in monitor result:", result.id);
                                          toast.error("No report available", {
                                            description: "This monitor run doesn't have a report",
                                          });
                                        }
                                      }}
                                    >
                                      <PlaywrightLogo className="h-4 w-4 hover:opacity-80 transition-opacity" />
                                    </button>
                                  )}
                                </span>
                              </td>
                              {/* Cells stay on one line; long values end in an ellipsis and show in full on hover. */}
                              <td className="px-3 py-[11.5px] overflow-hidden text-sm text-muted-foreground">
                                <span
                                  className="whitespace-nowrap"
                                  title={toValidDate(result.checkedAt) ? formatTimestamp(toValidDate(result.checkedAt), { seconds: true }) : undefined}
                                >
                                  {formatDateTime(result.checkedAt)}
                                </span>
                              </td>
                              <td className="px-3 py-[11.5px] overflow-hidden text-xs text-muted-foreground">
                                {locationMetadata ? (
                                  <span className="flex min-w-0 items-center gap-1">
                                    {locationMetadata.flag && (
                                      <span className="shrink-0 text-[16px]">
                                        {locationMetadata.flag}
                                      </span>
                                    )}
                                    <TruncatedTextWithTooltip
                                      text={locationMetadata.name}
                                      className="min-w-0 font-medium"
                                      maxWidth="100%"
                                      maxLength={12}
                                    />
                                  </span>
                                ) : (
                                  <TruncatedTextWithTooltip
                                    text={result.location || "N/A"}
                                    maxWidth="100%"
                                    maxLength={14}
                                  />
                                )}
                              </td>
                              <td className="px-3 py-[11.5px] whitespace-nowrap overflow-hidden text-ellipsis text-sm text-muted-foreground">
                                {result.responseTimeMs !== null &&
                                  result.responseTimeMs !== undefined
                                  ? formatResponseTime(result.responseTimeMs)
                                  : "N/A"}
                              </td>
                              {aiEndpoint && (
                                <td className="px-3 py-[11.5px] whitespace-nowrap overflow-hidden text-ellipsis text-sm text-muted-foreground" data-testid="ai-row-first-token">
                                  {typeof aiDetails(result)?.firstTokenMs === "number"
                                    ? formatResponseTime(aiDetails(result)!.firstTokenMs as number)
                                    : "N/A"}
                                </td>
                              )}
                              {aiEndpoint && (
                                <td className="px-3 py-[11.5px] whitespace-nowrap overflow-hidden text-ellipsis text-sm text-muted-foreground" data-testid="ai-row-tokens">
                                  {formatTokens(aiDetails(result))}
                                </td>
                              )}
                              {isMcp && (
                                <td className="px-3 py-[11.5px] whitespace-nowrap overflow-hidden text-ellipsis text-sm text-muted-foreground" data-testid="mcp-row-tools">
                                  {typeof result.details?.mcp?.toolCount === "number" ? result.details.mcp.toolCount : "N/A"}
                                </td>
                              )}
                              {showPassRate && (
                                <td className="px-3 py-[11.5px] whitespace-nowrap overflow-hidden text-ellipsis text-sm text-muted-foreground" data-testid="agent-row-pass-rate">
                                  {typeof agentPassRate(result) === "number" ? `${Math.round((agentPassRate(result) as number) * 100)}%` : "N/A"}
                                </td>
                              )}
                              <td className="px-3 py-[11.5px] overflow-hidden text-xs text-muted-foreground" data-testid="result-error">
                                {failureText ? (
                                  <TruncatedTextWithTooltip text={failureText} maxWidth="100%" maxLength={24} />
                                ) : (
                                  "N/A"
                                )}
                              </td>
                            </tr>
                          );
                        })
                      ) : (
                        // Empty state
                        <TableMessageRow colSpan={resultColumnCount} className="py-10">
                          <PanelState
                            icon={resultsError ? TriangleAlert : ListChecks}
                            title={emptyTitle}
                            hint={emptyDescription}
                            role={resultsError ? "alert" : undefined}
                            action={resultsError ? <Button type="button" variant="outline" size="sm" onClick={() => void refetchResults()}>Retry</Button> : undefined}
                          />
                        </TableMessageRow>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
              {/* Shown while rows load and once there are results, so the pager never appears late and moves the rows. */}
              {(showResultsSkeleton || (paginatedTableResults.length > 0 && paginationMeta)) && (
                  <div className="flex items-center justify-between px-4 py-3 border-t flex-shrink-0 bg-card rounded-b-lg" data-fit-pager="">
                    <div className="text-sm text-muted-foreground tabular-nums">
                      {totalPages > 0 ? `Page ${currentPage} of ${totalPages}` : "\u00a0"}
                    </div>
                    <div className="flex items-center space-x-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setCurrentPage((prev) => Math.max(1, prev - 1))
                        }
                        disabled={currentPage === 1 || isLoadingResults || showResultsSkeleton}
                        className="min-w-[80px]"
                      >
                        Previous
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setCurrentPage((prev) =>
                            Math.min(totalPages, prev + 1)
                          )
                        }
                        disabled={
                          currentPage === totalPages || isLoadingResults || showResultsSkeleton
                        }
                        className="min-w-[60px]"
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                )}
            </CardContent>
          </Card>
          </FitPanel>
        </div>
        )}

        <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
              <AlertDialogDescription>
                This action cannot be undone. This will permanently delete the
                monitor &quot;{monitor.name}&quot; and all its associated data.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isDeleting}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDelete}
                disabled={isDeleting}
                className={buttonVariants({ variant: "destructive" })}
              >
                {isDeleting ? (
                  <div className="flex items-center gap-2">
                    <Spinner size="sm" />
                    Deleting...
                  </div>
                ) : (
                  "Delete"
                )}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Playwright Report Modal - Full Screen Overlay */}
        {reportModalOpen && selectedReportUrl && (
          <div className="fixed inset-0 z-50 bg-card/80 backdrop-blur-sm">
            <div className="fixed inset-2 bg-card rounded-lg sm:inset-8 shadow-lg flex flex-col overflow-hidden border">
              <div className="p-4 border-b flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <PlaywrightLogo width={36} height={36} />
                  <h2 className="text-xl font-semibold">Monitor report</h2>
                </div>
                <Button
                  aria-label="Close report"
                  className="cursor-pointer bg-secondary hover:bg-secondary/90"
                  size="sm"
                  onClick={() => {
                    setReportModalOpen(false);
                    setSelectedReportUrl(null);
                  }}
                >
                  <X className="h-4 w-4 text-secondary-foreground" />
                </Button>
              </div>
              <div className="flex-grow overflow-hidden">
                <ReportViewer
                  reportUrl={selectedReportUrl}
                  containerClassName="w-full h-full"
                  iframeClassName="w-full h-full"
                  loadingMessage="Loading monitor report..."
                  hideEmptyMessage={true}
                  hideFullscreenButton={true}
                  hideReloadButton={true}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
