"use client";

import { useCallback, useRef, useState } from "react";
import { PlaywrightAnalyticsTab } from "./playwright-analytics-tab";
import { AnalyticsFilters } from "./analytics-filters";
import { ANALYTICS_DESCRIPTION } from "./analytics-description";
import { resolveAnalyticsJob, useAnalyticsJob, useReconcileAnalyticsJob } from "./use-analytics-job";

/** Playwright job analytics for the Runs page: filters and charts. */
export function PlaywrightAnalyticsView() {
  const { jobParam, setJob: setSelectedJob } = useAnalyticsJob();
  const [period, setPeriod] = useState(30);
  const [jobs, setJobs] = useState<Array<{ id: string; name: string }>>([]);
  const jobsLoadedRef = useRef(false);
  const selectedJob = resolveAnalyticsJob(jobParam, jobs);
  useReconcileAnalyticsJob(selectedJob, jobParam, jobs.length > 0, setSelectedJob);

  const handleJobsLoaded = useCallback(
    (loaded: Array<{ id: string; name: string }>) => {
      if (jobsLoadedRef.current) return;
      jobsLoadedRef.current = true;
      setJobs(loaded);
    },
    []
  );

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{ANALYTICS_DESCRIPTION}</p>
      <AnalyticsFilters
        jobs={jobs}
        selectedJob={selectedJob}
        onJobChange={setSelectedJob}
        period={period}
        onPeriodChange={setPeriod}
      />
      <PlaywrightAnalyticsTab
        selectedJob={selectedJob ?? ""}
        onJobChange={setSelectedJob}
        period={period}
        onPeriodChange={setPeriod}
        onJobsLoaded={handleJobsLoaded}
      />
    </div>
  );
}
