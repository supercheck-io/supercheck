"use client";

import { statusCardsGridClass } from "./status-cards-grid";
import { useCallback, useEffect, useRef, useState, useMemo, type ReactNode } from "react";
import { runStatuses, triggerTypes } from "./data";
import { toast } from "sonner";
import { ReportViewer } from "@/components/shared/report-viewer";
import { formatDistanceToNow } from "date-fns";
import { formatTimestamp } from "@/lib/date-utils";
import { useHydrated } from "@/hooks/use-hydrated";
import {
  ClockIcon,
  ChevronLeft,
  CalendarClock,
  Copy,
  Trash2,
  Code,
  CalendarDays,
  FolderOpen,
  MapPin,
  ShieldOff,
  Ban,
} from "lucide-react";
import { canCancelRuns, canManageRuns } from "@/lib/rbac/client-permissions";
import { canCancelRun, type RunStatus } from "@/lib/job-status-utils";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { Role } from "@/lib/rbac/permissions-client";
import { Spinner } from "@/components/ui/spinner";
import { RunStatusListener } from "./run-status-listener";
import { TestRunStatus } from "@/db/schema";
import { Button, buttonVariants } from "@/components/ui/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getBackTarget } from "@/lib/run-navigation";

const DEFAULT_BACK = getBackTarget(null);
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { NavUser } from "@/components/nav-user";
import { SupercheckLogo } from "@/components/logo/supercheck-logo";
import { K6Logo } from "@/components/logo/k6-logo";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { Home } from "lucide-react";
import { PerformanceTestReport } from "@/components/playground/performance-test-report";
import type { K6RunStatus } from "@/lib/k6-runs";
import { AIJobAnalyzeButton } from "./ai-job-analyze-button";
import { useLocationMetadata } from "@/hooks/use-locations";
import { AgentResultsButton, type AgentRunSummary } from "./agent-results-card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { formatBillingBlockedMessage, isBillingBlockedStatus } from "@/lib/billing-errors";
import { ACTION_ICON } from "@/lib/action-icons";


// Type based on the actual API response from /api/runs/[runId]
type RunResponse = {
  id: string;
  jobId: string | null;
  jobName?: string;
  projectName?: string;
  jobType?: string;
  status: string;
  duration?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  logs?: string | null;
  errorDetails?: string | null;
  reportUrl?: string | null;
  timestamp?: string;
  testCount?: number;
  trigger?: string;
  location?: string | null;
  /** Sanitized runs.metadata.agent; absent for runs without agent tests. */
  agent?: AgentRunSummary | null;
  /** Server-computed; the agent card is fetched and shown only for these runs. */
  isAgentRun?: boolean;
};

// Below lg the page scrolls, so the report gets a viewport-relative height; at lg+ the
// page is viewport-fit (data-fit-viewport) and the report fills the space under the header.
const reportFitClass =
  "h-[75svh] min-h-[420px] lg:h-auto lg:min-h-[240px] lg:flex-1";

export function RunDetails({
  run,
  isNotificationView = false,
  back = DEFAULT_BACK,
  failureLine,
}: {
  run: RunResponse;
  isNotificationView?: boolean;
  /** Where Back returns to; the page derives it from `?from=`. */
  back?: { href: string; label: string };
  /** What broke and why, rendered by the page for a failed run. */
  failureLine?: ReactNode;
}) {
  const router = useRouter();
  // The relative time and zoned tooltip depend on the viewer's clock and zone: shown after hydration (#418).
  const hydrated = useHydrated();
  const [reportUrl, setReportUrl] = useState("");
  const [duration, setDuration] = useState<string | undefined>(
    run.duration || undefined
  );
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [userRole, setUserRole] = useState<Role | null>(null);
  const [permissionsLoading, setPermissionsLoading] = useState(true);
  const isPerformanceRun = run.jobType === "k6";
  const [headerLocation, setHeaderLocation] = useState<string | null>(
    run.location ?? null
  );
  const [currentErrorDetails, setCurrentErrorDetails] = useState<string | null>(
    run.errorDetails ?? null
  );
  // A run that ends while open shows an end time at once; the refreshed run prop then supplies the stored one.
  const [completedAt, setCompletedAt] = useState<string | null>(
    run.completedAt ?? null
  );

  // Display-only metadata: includes regions disabled after this run executed
  const { locations: dynamicLocations } = useLocationMetadata();

  // Build a lookup from dynamic data
  const locationLookup = useMemo(() => {
    const map: Record<string, { flag: string; name: string }> = {};
    for (const loc of dynamicLocations) {
      map[loc.code] = {
        flag: loc.flag || "📍",
        name: loc.isEnabled === false ? `${loc.name} (inactive)` : loc.name,
      };
    }
    return map;
  }, [dynamicLocations]);

  // Helper function to format location display with flag and name.
  // "global" means "any available worker" (legacy or explicit selection).
  // null/undefined means location was not tracked (e.g. Playwright tests).
  const formatLocationDisplay = (
    location: string | null
  ): { flag: string; name: string } => {
    if (!location) {
      return { flag: "🌍", name: "Global" };
    }

    const lower = location.toLowerCase();
    if (lower === "global") {
      return { flag: "🌍", name: "Global" };
    }
    if (lower === "local") {
      return { flag: "🏠", name: "Local" };
    }

    return locationLookup[location] || { flag: "📍", name: location };
  };

  // Helper to validate status is one of the allowed values
  const mapStatusForDisplay = (status: string): TestRunStatus => {
    const statusLower = status.toLowerCase();

    switch (statusLower) {
      case "queued":
        return "queued";
      case "running":
        return "running";
      case "passed":
        return "passed";
      case "failed":
        return "failed";
	      case "error":
	        return "error";
	      case "blocked":
	        return "blocked";
	      default:
        console.warn(`Unknown status: ${status}, defaulting to running`);
        return "running";
    }
  };

  const [currentStatus, setCurrentStatus] = useState<TestRunStatus>(
    mapStatusForDisplay(run.status as TestRunStatus)
  );
  // A queued run is still in flight: it can be cancelled and has no report yet.
  const inFlight = currentStatus === "running" || currentStatus === "queued";

  useEffect(() => {
    if (run.reportUrl) {
      // Use the API proxy with direct UUID format instead of /jobs/ prefix
      const apiUrl = `/api/test-results/${run.id}/report/index.html`;
      setReportUrl(apiUrl);
    } else {
      // If no report URL, still try to use the test-results API with direct UUID
      const apiUrl = `/api/test-results/${run.id}/report/index.html`;
      setReportUrl(apiUrl);
    }

    // Always update status and duration regardless of reportUrl
    setCurrentStatus(mapStatusForDisplay(run.status as TestRunStatus));
    setDuration(run.duration || undefined);
    // The live status event carries no errorDetails, so a cancellation finishing later is recognised from the refreshed prop.
    setCurrentErrorDetails(run.errorDetails ?? null);
    setCompletedAt((current) => run.completedAt ?? current);

    // Fetch user permissions for this run
    const fetchPermissions = async () => {
      try {
        setPermissionsLoading(true);
        const response = await fetch(`/api/runs/${run.id}/permissions`);

        if (!response.ok) {
          console.error("Failed to fetch permissions:", response.status);
          return;
        }

        const data = await response.json();
        if (data.success && data.data) {
          setUserRole(data.data.userRole);
        }
      } catch (error) {
        console.error("Error fetching permissions:", error);
      } finally {
        setPermissionsLoading(false);
      }
    };

    fetchPermissions();

    // No need for refresh timer since we're using SSE for real-time updates
  }, [run.reportUrl, run.status, run.id, run.duration, run.errorDetails, run.completedAt]);

  // Format the duration for display
  const formatDuration = (durationStr?: string) => {
    if (!durationStr) return "Unknown";

    // If it's already a nicely formatted string like "3s" or "1m 30s", just return it
    if (
      typeof durationStr === "string" &&
      (durationStr.includes("s") || durationStr.includes("m"))
    ) {
      return durationStr;
    }

    // Try to parse as number of seconds
    const seconds = parseInt(durationStr, 10);
    if (!isNaN(seconds)) {
      if (seconds === 0) return "< 1s"; // Show something meaningful for zero seconds

      // Format seconds into a readable string
      const minutes = Math.floor(seconds / 60);
      const remainingSeconds = seconds % 60;

      if (minutes > 0) {
        return `${minutes}m ${remainingSeconds > 0 ? `${remainingSeconds}s` : ""
          }`.trim();
      } else {
        return `${seconds}s`;
      }
    }

    // If we can't parse it, just return the original string
    return durationStr;
  };

  // Handle status updates from SSE - memoized to prevent unnecessary re-renders
	  const handleStatusUpdate = useCallback(
	    (status: string, newReportUrl?: string, newDuration?: string, errorDetails?: string | null) => {
	      if (status !== currentStatus) {
	        setCurrentStatus(mapStatusForDisplay(status as TestRunStatus));
	      }
	      if (["passed", "failed", "error", "blocked"].includes(status)) {
	        setCompletedAt((current) => current ?? new Date().toISOString());
	      }
	      if (typeof errorDetails === "string") {
	        setCurrentErrorDetails(errorDetails);
	      }

      if (newReportUrl) {
        // Regardless of the reportUrl from SSE, use our API proxy with direct UUID
        const apiUrl = `/api/test-results/${run.id}/report/index.html`;
        setReportUrl(apiUrl);
      }

      // Update duration if it changed
      if (newDuration && newDuration !== duration) {
        setDuration(newDuration);
      }
    },
    [currentStatus, run.id, duration]
  );

	  // The summary is written when the run finishes, so a run watched live fetches it once it ends.
  const [agent, setAgent] = useState(run.agent ?? null);
  const showAgentCard = Boolean(run.isAgentRun || run.agent?.tests?.length);
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentError, setAgentError] = useState(false);
  const startedLive = useRef(run.status === "running" || run.status === "queued");
  useEffect(() => {
    if (!showAgentCard || !startedLive.current || !["passed", "failed", "error"].includes(currentStatus)) return;
    startedLive.current = false;
    setAgentLoading(true);
    fetch(`/api/runs/${encodeURIComponent(run.id)}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data) => setAgent(data?.agent ?? null))
      .catch(() => setAgentError(true))
      .finally(() => setAgentLoading(false));
  }, [currentStatus, run.id, showAgentCard]);

  // A user cancellation is stored as an error run with the marker, as the runs list shows it.
  const displayStatus =
    currentStatus === "error" && currentErrorDetails === RUN_CANCELLATION_MARKER
      ? "cancelled"
      : currentStatus;
  const statusInfo = runStatuses.find((s) => s.value === displayStatus);
  const showFailureLine = Boolean(failureLine) && (displayStatus === "failed" || displayStatus === "error");
  // The notification report takes what the header above it leaves of the window.
  const notificationHeight = showFailureLine ? "h-[calc(100vh-270px)] min-h-[400px] md:h-[calc(100vh-356px)]" : "h-[calc(100vh-270px)]";
	  const isBillingBlocked = isBillingBlockedStatus(currentStatus);
  // A failed run with no report explains itself; billing blocks and cancellations have their own display, and
  // a run with a report keeps the viewer's own load errors (its stored text is the user's test failure).
  const failureReason =
    !run.reportUrl &&
    ["failed", "error"].includes(currentStatus) &&
    displayStatus !== "cancelled" &&
    currentErrorDetails
      ? currentErrorDetails
      : null;

  const handleDeleteRun = async () => {
    setIsDeleting(true);
    try {
      // Use a simpler direct DELETE request to the [id] route
      const response = await fetch(`/api/runs/${encodeURIComponent(run.id)}`, {
        method: "DELETE",
        headers: {
          Accept: "application/json",
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error("Error response:", errorText);
        throw new Error(`Failed to delete run (status ${response.status})`);
      }

      toast.success("Run deleted successfully");

      // Close dialog first
      setShowDeleteDialog(false);

      // Use router for navigation without full page refresh
      router.push(back.href);
    } catch (error) {
      console.error("Error deleting run:", error);
      toast.error("Failed to delete run", {
        description:
          error instanceof Error ? error.message : "An unknown error occurred",
      });
      setShowDeleteDialog(false);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleCancelRun = async () => {
    setIsCancelling(true);
    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(run.id)}/cancel`,
        { method: "POST" }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        toast.error("Failed to cancel run", {
          description: errorData.error || "Unknown error occurred",
        });
        return;
      }

      const data = await response.json();

      // Marked, but the stop signal could not reach the worker (Redis down): the run may still be executing.
      if (data.signalSent === false) {
        toast.warning("Cancellation not confirmed", {
          description: data.message,
        });
        return;
      }

      // A worker still executing stops on its own; the live status listener reports when it does.
      if (data.cancellationComplete === false) {
        // The route has stored the marker; the live "error" event carries no errorDetails, so show Cancelled once it lands.
        setCurrentErrorDetails(RUN_CANCELLATION_MARKER);
        toast.info("Cancellation requested", { description: data.message });
        return;
      }

      toast.success("Run cancelled", {
        description: "The execution has been cancelled successfully",
      });
      // A cancelled run is stored as "error" with the cancellation marker.
      setCurrentStatus("error");
      setCurrentErrorDetails(RUN_CANCELLATION_MARKER);
      setCompletedAt((current) => current ?? new Date().toISOString());
    } catch (error) {
      toast.error("Error cancelling run", {
        description: error instanceof Error ? error.message : "Network error",
      });
    } finally {
      setIsCancelling(false);
      setShowCancelDialog(false);
    }
  };

  return (
    <div
      className={
        isNotificationView
          ? "h-full overflow-hidden"
          : "flex min-h-0 flex-1 flex-col overflow-hidden"
      }
    >
      {/* Status listener for real-time updates */}
      <RunStatusListener
        runId={run.id}
	        status={run.status}
	        onStatusUpdate={handleStatusUpdate}
	      />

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
              <span className="text-foreground">Job Report</span>
            </div>
          </div>
          <NavUser />
        </div>
      )}

      {/* Main header similar to monitor details */}
      <div className="border rounded-lg p-4 mb-4 shadow-sm bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            {!isNotificationView && (
              <Button variant="outline" size="icon" className="h-7 w-7" asChild>
                <Link href={back.href}>
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span className="sr-only">{back.label}</span>
                </Link>
              </Button>
            )}
            <div>
              <div className="flex flex-wrap items-center gap-2">
                {run.jobType ? (
                  run.jobType === "k6" ? (
                    <K6Logo width={28} height={28} />
                  ) : (
                    <PlaywrightLogo width={28} height={28} />
                  )
                ) : null}
                <h1 className="text-2xl font-semibold">
                  {run.jobName && run.jobName.length > 40
                    ? run.jobName.slice(0, 40) + "..."
                    : run.jobName || "Unknown Job"}
                </h1>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
          {showAgentCard ? <AgentResultsButton agent={agent} loading={agentLoading} error={agentError} /> : null}
          {!isNotificationView && (
            <div className="flex flex-wrap items-center gap-2">
              {!permissionsLoading &&
                userRole &&
                canCancelRuns(userRole) &&
                // Unknown statuses (e.g. cancelled) display as running, so check the stored status too.
                canCancelRun(run.status as RunStatus) &&
                inFlight && (
                  // Neutral, unlike Delete: cancelling stops the run but keeps it and its results.
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9 px-3 flex items-center"
                    onClick={() => setShowCancelDialog(true)}
                    disabled={isCancelling}
                  >
                    <Ban className="h-4 w-4 mr-1" />
                    Cancel run
                  </Button>
                )}

              {/* Loading permissions */}
              {permissionsLoading && (
                <div className="h-9 px-3 flex items-center justify-center border rounded-md bg-muted/50 border-border/50">
                  <Spinner size="sm" className="text-muted-foreground" />
                </div>
              )}

              {/* Show disabled delete button for viewer role */}
              {!permissionsLoading && userRole && !canManageRuns(userRole) && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-9 px-3 flex items-center"
                  disabled
                >
                  <Trash2 className={`h-4 w-4 mr-1 ${ACTION_ICON.delete}`} />
                  Delete
                </Button>
              )}

              {!permissionsLoading && userRole && canManageRuns(userRole) && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9 px-3 flex items-center"
                    onClick={() => setShowDeleteDialog(true)}
                  >
                    <Trash2 className={`h-4 w-4 mr-1 ${ACTION_ICON.delete}`} />
                    Delete
                  </Button>

                  <AIJobAnalyzeButton
                    runId={run.id}
                    jobName={run.jobName || "Unknown Job"}
                    jobType={run.jobType || "playwright"}
                  />
                </>
              )}

            </div>
          )}
          </div>
        </div>

        {/* Status cards - similar to monitor details but with appropriate content */}
        <div className={statusCardsGridClass(Boolean(run.jobId))}>
          <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
            {statusInfo && (
              <statusInfo.icon
                className={`h-6 w-6 min-w-6 mr-2 ${statusInfo.color}`}
              />
            )}
            <div className="min-w-0 w-full">
              <div className="text-xs font-medium text-muted-foreground">
                Status
              </div>
              <div className="text-sm font-semibold truncate">
                {statusInfo?.label || "Unknown"}
              </div>
            </div>
          </div>

          <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
            {(() => {
              const triggerType = triggerTypes.find(
                (t) => t.value === run.trigger
              );
              const Icon = triggerType?.icon || Code;
              const color = triggerType?.color || "text-gray-500";
              const label = triggerType?.label || "Unknown";

              return (
                <>
                  <Icon className={`h-6 w-6 min-w-6 mr-2 ${color}`} />
                  <div className="min-w-0 w-full">
                    <div className="text-xs font-medium text-muted-foreground">
                      Trigger
                    </div>
                    <div className="text-sm font-semibold truncate">
                      {label}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>

          {isPerformanceRun ? (
            <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
              <MapPin className="h-6 w-6 min-w-6 mr-2 text-success" />
              <div className="min-w-0 w-full">
                <div className="text-xs font-medium text-muted-foreground">
                  Location
                </div>
                <div className="text-sm font-semibold truncate flex items-center gap-1.5">
                  {(() => {
                    const locationDisplay =
                      formatLocationDisplay(headerLocation);
                    return (
                      <>
                        <span className="text-base">
                          {locationDisplay.flag}
                        </span>
                        <span>{locationDisplay.name}</span>
                      </>
                    );
                  })()}
                </div>
              </div>
            </div>
          ) : (
            <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
              <Code className="h-6 w-6 min-w-6 mr-2 text-automate" />
              <div className="min-w-0 w-full">
                <div className="text-xs font-medium text-muted-foreground">
                  Tests Executed
                </div>
                <div className="text-sm font-semibold truncate">
                  {run.testCount}
                </div>
              </div>
            </div>
          )}

          <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
            <ClockIcon className="h-6 w-6 min-w-6 mr-2 text-orange-400" />
            <div className="min-w-0 w-full">
              <div className="text-xs font-medium text-muted-foreground">
                Duration
              </div>
              <div className="text-sm font-semibold truncate">
                {formatDuration(duration)}
              </div>
            </div>
          </div>

          <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
            <CalendarDays className="h-6 w-6 min-w-6 mr-2 text-purple-500" />
            <div className="min-w-0 w-full">
              <div className="text-xs font-medium text-muted-foreground">
                Completed
              </div>
              <div className="text-sm font-semibold truncate" title={completedAt && hydrated ? formatTimestamp(completedAt) : undefined}>
                {completedAt
                  ? hydrated && formatDistanceToNow(new Date(completedAt), {
                    addSuffix: true,
                  })
                  : inFlight
                    ? "In Progress"
                    : "Unknown"}
              </div>
            </div>
          </div>

          <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
            <FolderOpen className="h-6 w-6 min-w-6 mr-2 text-amber-400" />
            <div className="min-w-0 w-full">
              <div className="text-xs font-medium text-muted-foreground">
                Project
              </div>
              <div className="text-sm font-semibold truncate">
                {run.projectName || "No Project"}
              </div>
            </div>
          </div>

          {run.jobId ? (
          <div className="bg-muted/30 rounded-lg p-2 border flex items-center overflow-hidden">
            <CalendarClock className="h-6 w-6 min-w-6 mr-2 text-automate" />
            <div className="min-w-0 w-full">
              <div className="flex justify-between items-center">
                <div className="text-xs font-medium text-muted-foreground">
                  Job ID
                </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-5 w-5 p-0 ml-1"
                    aria-label="Copy job ID"
                    onClick={() => {
                      navigator.clipboard.writeText(run.jobId ?? "");
                      toast.success("Job ID copied");
                    }}
                  >
                    <Copy className={`h-3 w-3 ${ACTION_ICON.copy}`} />
                  </Button>
              </div>
              <div className="text-sm font-semibold truncate">
                {run.jobId}
              </div>
            </div>
          </div>
          ) : null}
        </div>
        {showFailureLine && failureLine}
      </div>

	      {isBillingBlocked ? (
	        <Alert className="mb-4 border-failure/30 bg-failure/10 text-foreground">
	          <ShieldOff className="h-4 w-4 text-failure" />
	          <AlertTitle>Execution blocked by spending limit</AlertTitle>
	          <AlertDescription>
	            {formatBillingBlockedMessage(currentErrorDetails)}
	          </AlertDescription>
	        </Alert>
	      ) : null}



	      <div className={`bg-card rounded-lg border overflow-hidden ${isNotificationView ? "" : reportFitClass}`}>
        {isPerformanceRun ? (
          <div className={isNotificationView ? notificationHeight : "h-full"}>
            <PerformanceTestReport
              runId={run.id}
              failureReason={failureReason}
              onStatusChange={(status: K6RunStatus, payload) => {
                handleStatusUpdate(
                  status,
                  payload?.reportUrl,
                  payload?.duration
                );
                if (payload?.location && payload.location !== headerLocation) {
                  setHeaderLocation(payload.location);
                }
              }}
            />
          </div>
        ) : (
          <div className="w-full h-full">
            <ReportViewer
              reportUrl={reportUrl}
              isRunning={inFlight}
              failureReason={failureReason}
              backToLabel={back.label}
              backToUrl={back.href}
              containerClassName={
                isNotificationView
                  ? `w-full relative ${notificationHeight}`
                  : "w-full h-full relative"
              }
              iframeClassName="w-full h-full border-0 rounded-lg"
              hideEmptyMessage={true}
            />
          </div>
        )}
      </div>

      {/* Cancel confirmation dialog */}
      <AlertDialog open={showCancelDialog} onOpenChange={setShowCancelDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel Execution?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to cancel this test execution? This action
              cannot be undone and the run will be marked as cancelled.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isCancelling}>
              Continue Running
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleCancelRun();
              }}
              disabled={isCancelling}
              className={buttonVariants({ variant: "destructive" })}
            >
              {isCancelling ? (
                <div className="flex items-center gap-2">
                  <Spinner size="sm" />
                  Cancelling...
                </div>
              ) : (
                "Cancel Execution"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete confirmation dialog */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Run</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the run. This action cannot be
              undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleDeleteRun();
              }}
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
    </div>
  );
}
