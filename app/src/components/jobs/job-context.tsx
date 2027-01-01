"use client";

import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { toast } from "sonner";
import Link from "next/link";
import { currentPageFrom, runHref } from "@/lib/run-navigation";
import { useQueryClient } from "@tanstack/react-query";
import { jobStatuses } from "./data";
import { RUNS_QUERY_KEY } from "@/hooks/use-runs";
import { JOB_QUERY_KEY, JOBS_QUERY_KEY } from "@/hooks/use-jobs";
import { getExecutionsData } from "@/hooks/use-executions";
import { useProjectContext } from "@/hooks/use-project-context";
import {
  formatBillingBlockedMessage,
  isBillingBlockedError,
  isBillingBlockedStatus,
} from "@/lib/billing-errors";
interface JobStatusSSEPayload {
  status: string;
  jobId?: string;
  runId?: string;
  queue?: string;
  hasJobId?: boolean;
  [key: string]: unknown;
}

interface JobRunState {
  runId: string;
  jobId: string;
  jobName: string;
}

// Simple map to track job statuses within the session
interface JobStatuses {
  [jobId: string]: string;
}

// Map to track active runs for each job
interface ActiveRunsMap {
  [jobId: string]: JobRunState;
}

interface JobContextType {
  isAnyJobRunning: boolean;
  runningJobs: Set<string>;
  isJobRunning: (jobId: string) => boolean;
  getJobStatus: (jobId: string) => string | null;
  setJobRunning: (isRunning: boolean, jobId?: string) => void;
  setJobStatus: (jobId: string, status: string) => void;
  activeRuns: ActiveRunsMap;
  startJobRun: (runId: string, jobId: string, jobName: string) => void;
  completeJobRun: (success: boolean, jobId: string, runId: string) => void;
}

const JobContext = createContext<JobContextType | undefined>(undefined);

// React component to display job status by reading from context
export function JobStatusDisplay({
  jobId,
  dbStatus,
  lastRunErrorDetails,
}: {
  jobId: string;
  dbStatus: string;
  lastRunErrorDetails?: string | null;
}) {
  const { isJobRunning, getJobStatus } = useJobContext();

  // Compute effective status directly - no need for useState/useEffect
  // Determine status priority: running > context status > db status
  const computeEffectiveStatus = (): string => {
    if (isJobRunning(jobId)) {
      return "running";
    }

    const contextStatus = getJobStatus(jobId);
    if (contextStatus) {
      return isBillingBlockedStatus(contextStatus) ? "blocked" : contextStatus;
    }

    if (isBillingBlockedStatus(dbStatus) || isBillingBlockedError(lastRunErrorDetails)) {
      return "blocked";
    }

    return dbStatus || "pending";
  };

  const displayStatus = computeEffectiveStatus();

  const statusInfo =
    jobStatuses.find((status) => status.value === displayStatus) ||
    jobStatuses.find((status) => status.value === "pending");

  const StatusIcon = statusInfo?.icon || jobStatuses[0].icon;
  const statusTitle =
    displayStatus === "blocked"
      ? formatBillingBlockedMessage(lastRunErrorDetails)
      : statusInfo?.label || jobStatuses[0].label;

  return (
    <div className="flex w-[120px] items-center" title={statusTitle}>
      <StatusIcon
        className={`mr-2 h-4 w-4 ${statusInfo?.color || jobStatuses[0].color}`}
      />
      <span>{statusInfo?.label || jobStatuses[0].label}</span>
    </div>
  );
}

export function JobProvider({ children }: { children: React.ReactNode }) {
  const [isAnyJobRunning, setIsAnyJobRunning] = useState(false);
  const [runningJobs, setRunningJobs] = useState<Set<string>>(new Set());
  // Simple in-memory job status tracking (not persisted)
  const [jobStatuses, setJobStatuses] = useState<JobStatuses>({});
  const [activeRuns, setActiveRuns] = useState<ActiveRunsMap>({});
  const eventSourcesRef = useRef<Map<string, EventSource>>(new Map());
  const activeRunsRef = useRef<ActiveRunsMap>({});
  const globalEventSourceRef = useRef<EventSource | null>(null);
  const connectRef = useRef<(() => void) | null>(null);
  const runToJobMapRef = useRef<
    Map<string, { jobId: string; jobName?: string }>
  >(new Map());
  // Runs whose result arrived: a list loaded just before must not show them as running again.
  const endedRunsRef = useRef<Set<string>>(new Set());
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const queryClient = useQueryClient();
  const { currentProject } = useProjectContext();
  const projectId = currentProject?.id;

  // Check if a specific job is running
  const isJobRunning = useCallback(
    (jobId: string): boolean => {
      return runningJobs.has(jobId);
    },
    [runningJobs]
  );

  // Get the status of a job from context
  const getJobStatus = useCallback(
    (jobId: string): string | null => {
      return jobStatuses[jobId] || null;
    },
    [jobStatuses]
  );

  // Set the status of a job in context
  const setJobStatus = useCallback((jobId: string, status: string) => {
    setJobStatuses((prev) => ({
      ...prev,
      [jobId]: status,
    }));

    // If status is running, add to running jobs
    if (status === "running") {
      setRunningJobs((prev) => {
        const newSet = new Set(prev);
        newSet.add(jobId);
        return newSet;
      });
      setIsAnyJobRunning(true);
    }
    // If status is terminal, remove from running jobs
    else if (["passed", "failed", "error", "completed", "blocked"].includes(status)) {
      setRunningJobs((prev) => {
        const newSet = new Set(prev);
        newSet.delete(jobId);
        if (newSet.size === 0) {
          setIsAnyJobRunning(false);
        }
        return newSet;
      });
    }
  }, []);

  const disconnect = useCallback(() => {
    globalEventSourceRef.current?.close();
    globalEventSourceRef.current = null;
    if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
    reconnectTimeoutRef.current = null;
  }, []);

  // Browsers allow six connections per site over plain HTTP (a local self-hosted install), shared by all tabs. A
  // hidden tab holds one only until the runs it follows have ended, whose results it still has to announce.
  const canDisconnect = useCallback(
    () =>
      document.visibilityState === "hidden" &&
      Object.keys(activeRunsRef.current).length === 0,
    []
  );

  useEffect(() => {
    activeRunsRef.current = activeRuns;
    if (canDisconnect()) disconnect();
    // The tab was hidden just before the run it started was confirmed.
    else if (!globalEventSourceRef.current) connectRef.current?.();
  }, [activeRuns, canDisconnect, disconnect]);

  // Define startJobRun as a useCallback before it's used in useEffect
  const startJobRun = useCallback(
    (runId: string, jobId: string, jobName: string) => {
      // Mark this job as running
      setRunningJobs((prev) => {
        const newSet = new Set(prev);
        newSet.add(jobId);
        return newSet;
      });

      // Update job status
      setJobStatus(jobId, "running");

      // Add this run to the active runs map
      setActiveRuns((prev) => {
        const updated = {
          ...prev,
          [jobId]: { runId, jobId, jobName },
        };
        activeRunsRef.current = updated;
        return updated;
      });

      runToJobMapRef.current.set(runId, { jobId, jobName });

      // Close existing SSE connection for this job if any
      if (eventSourcesRef.current.has(jobId)) {
        eventSourcesRef.current.get(jobId)?.close();
        eventSourcesRef.current.delete(jobId);
      }

      // Note: We rely on the global /api/job-status/events connection
      // set up in the useEffect below, not a per-job connection
      // Individual job events are filtered by runId in handleGlobalJobEvent

      // Update the global running state
      setIsAnyJobRunning(true);
    },
    [setJobStatus]
  );

  const handleGlobalJobEvent = useCallback(
    (payload: JobStatusSSEPayload) => {
      const runId =
        typeof payload.runId === "string" ? payload.runId : undefined;
      if (!runId || !payload?.status) {
        return;
      }

      const mapped = runToJobMapRef.current.get(runId);
      const jobId =
        mapped?.jobId ||
        (typeof payload.jobId === "string" ? payload.jobId : runId);
      const status = String(payload.status).toLowerCase();

      if (status === "running") {
        // A run started by a schedule, a trigger or another tab appears in open run lists without a reload.
        if (payload.hasJobId === true) queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
        const current = activeRunsRef.current[jobId];

        if (current && current.runId === runId) {
          setJobStatus(jobId, "running");
          return;
        }

        const jobName =
          mapped?.jobName || activeRunsRef.current[jobId]?.jobName || jobId;

        startJobRun(runId, jobId, jobName);
        return;
      }

      if (
        ["completed", "passed", "failed", "error", "blocked"].includes(status)
      ) {
        endedRunsRef.current.add(runId);
        const activeRun = activeRunsRef.current[jobId];
        // The late result of an earlier run says nothing about the one that is active now.
        if (!activeRun || activeRun.runId === runId) {
          setJobStatus(jobId, payload.status);
          // Only a cancelled or interrupted run ends in "error" here: it is no result, so the row shows what the server says.
          if (status === "error")
            setJobStatuses(({ [jobId]: _stopped, ...others }) => others);
        }
        // Every finished job run (scheduled, other tab or this one) changes the list's Last Run and the job page.
        // Active queries only: every project run ends here, and hidden caches refetch when they mount.
        if (payload.hasJobId === true) {
          queryClient.invalidateQueries({ queryKey: JOBS_QUERY_KEY });
          queryClient.invalidateQueries({ queryKey: [...JOB_QUERY_KEY, jobId] });
          // The job page's run history and summary follow this job's runs query.
          queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
        }
        const active = activeRun?.runId === runId;
        // A run that was forgotten because the list no longer had it is still announced: its result can follow later.
        if (active || mapped) {
          const jobName =
            mapped?.jobName || activeRunsRef.current[jobId]?.jobName || jobId;
	          const passed = status === "completed" || status === "passed";
	          const isError = status === "error";
	          const isBlocked = status === "blocked";

          if (active) {
            // Remove from active runs
            setActiveRuns((prev) => {
              const newRuns = { ...prev };
              delete newRuns[jobId];
              activeRunsRef.current = newRuns;
              return newRuns;
            });

            // Remove from running jobs
            setRunningJobs((prev) => {
              const newSet = new Set(prev);
              newSet.delete(jobId);
              if (newSet.size === 0) {
                setIsAnyJobRunning(false);
              }
              return newSet;
            });
          }

          runToJobMapRef.current.delete(runId);

          // Only show toast for actual job runs (not playground runs)
          // Use hasJobId field from SSE payload (added to distinguish job vs playground runs)
          const isActualJob = payload.hasJobId === true;

          if (isActualJob) {
            // Show completion toast for job runs only
            let toastType: "success" | "error" | "info" = passed
              ? "success"
              : "error";
            let toastTitle = passed
              ? "Job execution passed"
              : "Job execution failed";
            let toastMessage = passed
              ? "All tests executed successfully."
              : "One or more tests did not complete successfully.";

	            if (isBlocked) {
	              toastType = "error";
	              toastTitle = "Job execution blocked";
	              toastMessage = formatBillingBlockedMessage(payload.errorDetails);
	            } else if (isError) {
              toastType = "info";
              toastTitle = "Job run stopped";
              toastMessage = "The run was cancelled or interrupted before it finished.";
            }

            toast[toastType](toastTitle, {
              description: (
                <>
                  {jobName}: {toastMessage}{" "}
                  <Link href={runHref(runId, currentPageFrom())} className="underline font-medium">
                    View run report
                  </Link>
                </>
              ),
              duration: 10000,
            });
          }

          // Invalidate React Query cache to refresh runs data
          queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY, refetchType: 'all' });
        }
      }
    },
    [setJobStatus, startJobRun, queryClient]
  );

  // Lets the job rows show what the server says again, for runs whose result this tab missed.
  const forgetRuns = useCallback(
    (ended: { jobId: string; runId: string }[]) => {
      const jobIds = new Set(ended.map(({ jobId }) => jobId));
      const without = <T,>(byJob: Record<string, T>) =>
        Object.fromEntries(
          Object.entries(byJob).filter(([jobId]) => !jobIds.has(jobId))
        );
      setActiveRuns(without);
      setJobStatuses(without);
      setRunningJobs((prev) => {
        const left = new Set([...prev].filter((jobId) => !jobIds.has(jobId)));
        if (left.size === 0) setIsAnyJobRunning(false);
        return left;
      });
      for (const queryKey of [JOBS_QUERY_KEY, JOB_QUERY_KEY, RUNS_QUERY_KEY])
        queryClient.invalidateQueries({ queryKey });
    },
    [queryClient]
  );

  useEffect(() => {
    let isMounted = true;
    let latestLoad = 0;

    // This function uses module-level cache, so multiple components calling it
    // will share the same cached data within 5 seconds
    const fetchRunningJobs = async (fresh: boolean) => {
      if (!projectId) return;
      const load = ++latestLoad;
      try {
        // The stream does not repeat what was sent while it was down, so a followed run missing from a list
        // loaded after now has ended.
        const followed = Object.values(activeRunsRef.current);
        // Once more after a failed request: an older answer is no longer used.
        const data =
          (await getExecutionsData(projectId, fresh || followed.length > 0)) ??
          (await getExecutionsData(projectId, true));
        if (!data) {
          return;
        }

        // An overtaken answer may name a run that the newer one already knows has ended.
        if (!isMounted || load !== latestLoad) {
          return;
        }

        const live = new Set(
          [...data.running, ...data.queued].map((item) => item.runId)
        );
        const ended = followed.filter(
          ({ jobId, runId }) =>
            !live.has(runId) && activeRunsRef.current[jobId]?.runId === runId
        );
        if (ended.length > 0) forgetRuns(ended);

        // A hidden tab follows no new run.
        if (document.visibilityState === "hidden") return;

        // Filter to only job executions (not playground) and map to expected format. Organization-wide roles also get
        // the runs of other projects, whose end the stream does not send.
        const runningJobsData = data.running
          .filter(
            (item) =>
              item.source === 'job' &&
              item.jobId &&
              item.projectId === projectId &&
              !endedRunsRef.current.has(item.runId)
          )
          .map((item) => ({
            jobId: item.jobId!,
            runId: item.runId,
            name: item.jobName,
          }));

        runningJobsData.forEach((job) => {
          if (!job?.jobId || !job?.runId) {
            return;
          }

          const current = activeRunsRef.current[job.jobId];

          if (current && current.runId === job.runId) {
            setJobStatus(job.jobId, "running");
            return;
          }

          startJobRun(job.runId, job.jobId, job.name ?? job.jobId);
        });
      } catch (error) {
        if (isMounted) {
          console.error("[JobContext] Error fetching running jobs:", error);
        }
      }
    };

    const connectToGlobalEvents = () => {
      disconnect();
      if (canDisconnect()) return;

      const source = new EventSource("/api/job-status/events");
      globalEventSourceRef.current = source;

      source.onopen = () => {
        reconnectAttemptsRef.current = 0;
        // Anew: a run in an older list may have ended before this connection could tell.
        void fetchRunningJobs(true);
      };

      source.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as JobStatusSSEPayload;
          // A hidden tab follows no new run; it catches up when it is shown.
          if (
            document.visibilityState === "hidden" &&
            !(data.runId && runToJobMapRef.current.has(data.runId))
          )
            return;
          handleGlobalJobEvent(data);
        } catch (parseError) {
          console.error(
            "[JobContext] Failed to parse job status event:",
            parseError
          );
        }
      };

      source.onerror = () => {
        source.close();
        if (!isMounted) {
          return;
        }

        if (reconnectTimeoutRef.current) {
          clearTimeout(reconnectTimeoutRef.current);
        }

        const attempt = reconnectAttemptsRef.current;
        const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
        reconnectAttemptsRef.current = attempt + 1;

        reconnectTimeoutRef.current = setTimeout(() => {
          if (!isMounted) {
            return;
          }
          connectToGlobalEvents();
        }, delay);
      };
    };

    const onVisibilityChange = () => {
      if (canDisconnect()) disconnect();
      if (document.visibilityState === "hidden") return;
      // Runs may have started or ended meanwhile: drop the remembered results and load the lists again.
      setJobStatuses({});
      for (const queryKey of [JOBS_QUERY_KEY, JOB_QUERY_KEY, RUNS_QUERY_KEY])
        queryClient.invalidateQueries({ queryKey });
      // A new connection loads the running jobs when it opens.
      if (globalEventSourceRef.current) void fetchRunningJobs(true);
      else connectToGlobalEvents();
    };

    void fetchRunningJobs(false);
    connectRef.current = connectToGlobalEvents;
    connectToGlobalEvents();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      isMounted = false;
      connectRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      disconnect();
    };
  }, [handleGlobalJobEvent, setJobStatus, startJobRun, forgetRuns, projectId, queryClient, canDisconnect, disconnect]);

  // Clean up event sources on unmount
  useEffect(() => {
    // Create a local variable that holds a reference to the Map
    const currentEventSources = eventSourcesRef.current;

    return () => {
      // Use the captured reference in cleanup
      currentEventSources.forEach((eventSource) => {
        eventSource.close();
      });
      currentEventSources.clear();
    };
  }, []);

  const setJobRunning = useCallback(
    (isRunning: boolean, jobId?: string) => {
      if (isRunning && jobId) {
        // Add job to running jobs
        setRunningJobs((prev) => {
          const newSet = new Set(prev);
          newSet.add(jobId);
          return newSet;
        });
        setIsAnyJobRunning(true);

        // Update job status in context
        setJobStatus(jobId, "running");
      } else if (!isRunning) {
        if (jobId) {
          // Remove specific job from running jobs
          setRunningJobs((prev) => {
            const newSet = new Set(prev);
            newSet.delete(jobId);
            // Update global state if no more jobs are running
            if (newSet.size === 0) {
              setIsAnyJobRunning(false);
            }
            return newSet;
          });

          // Remove the job from active runs
          setActiveRuns((prev) => {
            const newRuns = { ...prev };
            delete newRuns[jobId];
            activeRunsRef.current = newRuns;
            return newRuns;
          });

          runToJobMapRef.current.forEach((meta, runKey) => {
            if (meta.jobId === jobId) {
              runToJobMapRef.current.delete(runKey);
            }
          });

          // Close the event source for this job
          if (eventSourcesRef.current.has(jobId)) {
            eventSourcesRef.current.get(jobId)?.close();
            eventSourcesRef.current.delete(jobId);
          }
        } else {
          // Clear all running jobs
          setRunningJobs(new Set());
          setIsAnyJobRunning(false);

          // Reset all active runs
          setActiveRuns({});
          activeRunsRef.current = {};
          runToJobMapRef.current.clear();

          // Close all event sources
          eventSourcesRef.current.forEach((eventSource) => {
            eventSource.close();
          });
          eventSourcesRef.current.clear();
        }
      }
    },
    [setJobStatus]
  );

  const completeJobRun = useCallback(
    (success: boolean, jobId: string, runId: string) => {
      // This can be called manually if needed
      if (!activeRunsRef.current[jobId]) return;

      // Get job info
      const jobInfo = activeRunsRef.current[jobId];

      // Clean up resources
      if (eventSourcesRef.current.has(jobId)) {
        eventSourcesRef.current.get(jobId)?.close();
        eventSourcesRef.current.delete(jobId);
      }

      // Update job status
      setJobStatus(jobId, success ? "passed" : "failed");

      // Remove from running jobs
      setRunningJobs((prev) => {
        const newSet = new Set(prev);
        newSet.delete(jobId);
        if (newSet.size === 0) {
          setIsAnyJobRunning(false);
        }
        return newSet;
      });

      // Remove from active runs
      setActiveRuns((prev) => {
        const newRuns = { ...prev };
        delete newRuns[jobId];
        activeRunsRef.current = newRuns;
        return newRuns;
      });

      runToJobMapRef.current.delete(runId);

      // Show completion toast
      toast[success ? "success" : "error"](
        success ? "Job execution passed" : "Job execution failed",
        {
          description: (
            <>
              {jobInfo.jobName}:{" "}
              {success
                ? "All tests executed successfully."
                : "One or more tests did not complete successfully."}{" "}
              <Link href={runHref(runId, currentPageFrom())} className="underline font-medium">
                View run report
              </Link>
            </>
          ),
          duration: 10000,
        }
      );

      // Invalidate React Query cache to refresh runs data
      queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY, refetchType: 'all' });
    },
    [queryClient, setJobStatus]
  );

  // Memoize context value to prevent unnecessary re-renders
  const contextValue = useMemo(
    () => ({
      isAnyJobRunning,
      runningJobs,
      isJobRunning,
      getJobStatus,
      setJobRunning,
      setJobStatus,
      activeRuns,
      startJobRun,
      completeJobRun,
    }),
    [
      isAnyJobRunning,
      runningJobs,
      isJobRunning,
      getJobStatus,
      setJobRunning,
      setJobStatus,
      activeRuns,
      startJobRun,
      completeJobRun,
    ]
  );

  return (
    <JobContext.Provider value={contextValue}>{children}</JobContext.Provider>
  );
}

export function useJobContext() {
  const context = useContext(JobContext);
  if (context === undefined) {
    throw new Error("useJobContext must be used within a JobProvider");
  }
  return context;
}
